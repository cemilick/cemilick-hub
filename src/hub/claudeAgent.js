import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const INSTANCES_ROOT = join(process.env.CLAUDE_INSTANCES_ROOT || homedir(), 'claude-instances');
export const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude';
const CLAUDE_TIMEOUT_MS = Number(process.env.CLAUDE_TIMEOUT_MS || 65000);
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

export function ensureWorkspaceTrusted(configDir, workDir) {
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

export function stripAnsiAndTui(str) {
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

export function killTree(pid) {
    if (!pid) return;
    try {
        process.kill(-pid, 'SIGKILL');
    } catch {
        try {
            process.kill(pid, 'SIGKILL');
        } catch { }
    }
}

function readOAuthToken(configDir) {
    const candidates = ['.credentials.json', 'credentials.json'];
    for (const file of candidates) {
        const full = join(configDir, file);
        if (!existsSync(full)) continue;
        try {
            const parsed = JSON.parse(readFileSync(full, 'utf8'));
            const token = parsed?.claudeAiOauth?.accessToken || parsed?.accessToken;
            if (token) return token;
        } catch { }
    }
    return null;
}

function formatResetTime(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleString('id-ID', {
        timeZone: 'Asia/Jakarta',
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
    }) + ' WIB';
}

async function fetchInstanceUsage(configDir, instanceId) {
    const token = readOAuthToken(configDir);
    if (!token) {
        return `Token OAuth tidak ditemukan di ${instanceId} (.credentials.json). Jalankan login ulang pada instance ini terlebih dahulu.`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);

    try {
        const res = await fetch('https://api.anthropic.com/api/oauth/usage', {
            method: 'GET',
            headers: {
                Authorization: `Bearer ${token}`,
                'anthropic-beta': 'oauth-2025-04-20',
                'User-Agent': 'claude-code/2.0.0',
            },
            signal: controller.signal,
        });

        if (!res.ok) {
            const errText = await res.text().catch(() => '');
            return `Gagal mengambil usage (${res.status}): ${errText.slice(0, 200) || res.statusText}`;
        }

        const data = await res.json();
        const lines = [`Usage (${instanceId}):`];

        if (data.five_hour) {
            lines.push(`• Session (5 jam): ${data.five_hour.utilization ?? 0}% terpakai (reset ${formatResetTime(data.five_hour.resets_at)})`);
        }
        if (data.seven_day) {
            lines.push(`• Weekly (7 hari): ${data.seven_day.utilization ?? 0}% terpakai (reset ${formatResetTime(data.seven_day.resets_at)})`);
        }
        if (data.seven_day_opus) {
            lines.push(`• Weekly Opus: ${data.seven_day_opus.utilization ?? 0}% terpakai (reset ${formatResetTime(data.seven_day_opus.resets_at)})`);
        }
        if (data.seven_day_sonnet) {
            lines.push(`• Weekly Sonnet: ${data.seven_day_sonnet.utilization ?? 0}% terpakai (reset ${formatResetTime(data.seven_day_sonnet.resets_at)})`);
        }
        if (lines.length === 1) {
            lines.push(JSON.stringify(data, null, 2));
        }

        return lines.join('\n');
    } catch (err) {
        return `Error saat mengecek usage: ${err.message}`;
    } finally {
        clearTimeout(timer);
    }
}

function buildPrompt(history, message, systemContext) {
    const parts = [];
    if (systemContext && systemContext.trim()) {
        parts.push(`[Context / Role: ${systemContext.trim()}]`);
    }
    if (history.length > 0) {
        const recent = history
            .slice(-6)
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

        const child = spawn(CLAUDE_BIN, ['-p', prompt], {
            cwd: workDir,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
                ...process.env,
                CLAUDE_CONFIG_DIR: configDir,
            },
        });

        let stdout = '';
        let stderr = '';
        let settled = false;

        const done = (err, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (err) reject(err);
            else resolve(value);
        };

        const timer = setTimeout(() => {
            killTree(child.pid);
            done(new Error(`Eksekusi Claude melewati batas waktu ${Math.round(CLAUDE_TIMEOUT_MS / 1000)} detik`));
        }, CLAUDE_TIMEOUT_MS);

        child.stdout.on('data', (c) => {
            stdout += c.toString();
        });
        child.stderr.on('data', (c) => {
            stderr += c.toString();
        });
        child.on('error', (err) => {
            killTree(child.pid);
            done(err);
        });
        child.on('close', (code) => {
            clearTimeout(timer);
            if (settled) return;
            const cleanOut = stripAnsiAndTui(stdout).trim();
            const cleanErr = stripAnsiAndTui(stderr).trim();
            if (code === 0) done(null, cleanOut);
            else done(new Error(cleanErr || `Claude keluar dengan kode ${code}`));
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
    const reply =
        trimmed === '/usage'
            ? await fetchInstanceUsage(configDir, instanceId)
            : await runClaude({
                configDir,
                prompt: buildPrompt(sess.messages, trimmed, sess.systemContext),
                cwd: workingDir,
            });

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