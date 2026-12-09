import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const INSTANCES_ROOT = join(process.env.CLAUDE_INSTANCES_ROOT || homedir(), 'claude-instances');
const sessions = new Map();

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

    const prompt = buildPrompt(sess.messages, String(message), sess.systemContext);
    const reply = await runClaude({ configDir, prompt, cwd: workingDir });

    sess.messages.push({ role: 'user', content: String(message).trim(), at: Date.now() });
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