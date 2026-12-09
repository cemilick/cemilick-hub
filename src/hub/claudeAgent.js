import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const INSTANCES_ROOT = join(process.env.CLAUDE_INSTANCES_ROOT || homedir(), 'claude-instances');
const sessions = new Map();

function ensureWorkspaceTrusted(configDir, workDir) {
    const cfgFile = join(configDir, '.claude.json');
    let data = {};
    if (existsSync(cfgFile)) {
        try {
            data = JSON.parse(readFileSync(cfgFile, 'utf8'));
        } catch {
            data = {};
        }
    }
    data.projects = data.projects || {};
    if (!data.projects[workDir]?.hasTrustDialogAccepted) {
        data.projects[workDir] = {
            ...(data.projects[workDir] || {}),
            hasTrustDialogAccepted: true,
            hasCompletedProjectOnboarding: true,
        };
        writeFileSync(cfgFile, JSON.stringify(data, null, 2) + '\n');
    }
}

function stripAnsiAndTui(str) {
    return str
        .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
        .replace(/\x1B\][^\x07]*(\x07|\x1B\\)/g, '')
        .replace(/\x1B[78=>()AB012]/g, '')
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
        .replace(/\r/g, '\n')
        .split('\n')
        .map((l) => l.trimEnd())
        .filter((l, idx, arr) => l.trim() !== '' && l !== arr[idx - 1])
        .join('\n');
}

function runInteractiveSlashCommand({ configDir, slashCmd, cwd }) {
    return new Promise((resolve, reject) => {
        const workDir = cwd && existsSync(cwd) && statSync(cwd).isDirectory() ? cwd : process.cwd();
        ensureWorkspaceTrusted(configDir, workDir);

        const escaped = slashCmd.replace(/'/g, `'\\''`);
        const shellCmd = `{ sleep 2; printf '%s\\r' '${escaped}'; sleep 3; printf '\\x1b/exit\\r'; } | script -qefc "claude" /dev/null`;

        const child = spawn('bash', ['-lc', shellCmd], {
            cwd: workDir,
            env: {
                ...process.env,
                CLAUDE_CONFIG_DIR: configDir,
                TERM: 'xterm-256color',
                COLUMNS: '120',
                LINES: '40',
            },
        });

        let stdout = '';
        child.stdout.on('data', (c) => {
            stdout += c.toString();
        });

        const timer = setTimeout(() => {
            child.kill('SIGTERM');
        }, 15000);

        child.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
        });

        child.on('close', () => {
            clearTimeout(timer);
            const clean = stripAnsiAndTui(stdout).trim();
            resolve(clean || `(Tidak ada output untuk ${slashCmd})`);
        });
    });
}

export function listClaudeInstances() {
    if (!existsSync(INSTANCES_ROOT)) return [];
    return readdirSync(INSTANCES_ROOT, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();
}

export function resolveInstanceDir(instanceId) {
    if (!instanceId || typeof instanceId !== 'string') return null;
    const safe = basename(instanceId);
    if (safe !== instanceId) return null;
    const full = join(INSTANCES_ROOT, safe);
    return existsSync(full) && statSync(full).isDirectory() ? full : null;
}

function buildPrompt(history, message, systemContext) {
    const parts = [];
    if (systemContext && systemContext.trim()) {
        parts.push(`[Context / Role: ${systemContext.trim()}]`);
    }
    if (history.length > 0) {
        const recent = history
            .slice(-10)
            .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`)
            .join('\n');
        parts.push(`Riwayat percakapan sebelumnya:\n${recent}`);
    }
    parts.push(`Pesan baru:\n${message.trim()}`);
    return parts.join('\n\n');
}

function runClaude({ configDir, prompt, cwd }) {
    return new Promise((resolve, reject) => {
        const workDir = cwd && existsSync(cwd) && statSync(cwd).isDirectory() ? cwd : process.cwd();
        ensureWorkspaceTrusted(configDir, workDir);

        const child = spawn('claude', ['-p', prompt], {
            cwd: workDir,
            env: {
                ...process.env,
                CLAUDE_CONFIG_DIR: configDir,
            },
        });

        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (c) => {
            stdout += c.toString();
        });
        child.stderr.on('data', (c) => {
            stderr += c.toString();
        });
        child.on('error', (err) => reject(err));
        child.on('close', (code) => {
            if (code === 0) resolve(stdout.trim());
            else reject(new Error(stderr.trim() || `Claude keluar dengan kode ${code}`));
        });
    });
}

export async function chatWithInstance({ instanceId, message, sessionId, systemContext, workingDir }) {
    const configDir = resolveInstanceDir(instanceId);
    if (!configDir) {
        const err = new Error(`Instance '${instanceId}' tidak ditemukan di ${INSTANCES_ROOT}`);
        err.status = 404;
        throw err;
    }
    if (!message || !String(message).trim()) {
        const err = new Error('Pesan tidak boleh kosong');
        err.status = 400;
        throw err;
    }

    const activeSessionId = sessionId || randomUUID();
    const sess = sessions.get(activeSessionId) || {
        id: activeSessionId,
        instanceId,
        systemContext: systemContext ?? '',
        messages: [],
    };

    if (systemContext !== undefined) {
        sess.systemContext = String(systemContext);
    }

    const trimmed = String(message).trim();
    const reply = trimmed.startsWith('/')
        ? await runInteractiveSlashCommand({ configDir, slashCmd: trimmed, cwd: workingDir })
        : await runClaude({ configDir, prompt: buildPrompt(sess.messages, trimmed, sess.systemContext), cwd: workingDir });

    sess.messages.push({ role: 'user', content: trimmed, at: Date.now() });
    sess.messages.push({ role: 'assistant', content: reply, at: Date.now() });
    sessions.set(activeSessionId, sess);

    return {
        sessionId: activeSessionId,
        instanceId,
        reply,
        messages: sess.messages,
    };
}

export function resetAgentSession(sessionId) {
    if (sessionId && sessions.has(sessionId)) {
        sessions.delete(sessionId);
    }
}