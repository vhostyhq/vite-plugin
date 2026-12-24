import { execFileSync, fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { findFreePort } from '../src/utils.js';

const SERVERS = 6;
const ROUNDS = 10;

const repo = resolve(import.meta.dirname);
const children: ChildProcess[] = [];
let work: string;
let compiled: string;

// The next message from a child, or a rejection if it dies first
function reply(child: ChildProcess): Promise<any> {
    return new Promise((done, fail) => {
        const onExit = (code: number | null) => fail(new Error(`dev server process exited with ${code}`));
        child.once('exit', onExit);
        child.once('message', (message) => {
            child.off('exit', onExit);
            done(message);
        });
    });
}

function ask(child: ChildProcess, message: any): Promise<any> {
    const answer = reply(child);
    child.send(message);
    return answer;
}

beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), 'vhosty-race-'));

    // Child processes can't import the TypeScript source, so compile it. It
    // goes under node_modules so that its `import 'vite'` resolves.
    compiled = mkdtempSync(join(repo, '..', 'node_modules', '.vhosty-race-'));
    execFileSync(process.execPath, [
        join(repo, '..', 'node_modules', 'typescript', 'bin', 'tsc'),
        '-p', join(repo, '..', 'tsconfig.build.json'),
        '--outDir', compiled,
    ]);

    // laravel-vite-plugin skips the hot file under Vitest, and refuses to run in CI
    const env: NodeJS.ProcessEnv = { ...process.env, LARAVEL_BYPASS_ENV_CHECK: '1' };
    delete env.VITEST;

    for (let i = 0; i < SERVERS; i++) {
        children.push(fork(join(repo, 'fixtures', 'dev-server.mjs'), [pathToFileURL(join(compiled, 'index.js')).href], { env }));
    }
    await Promise.all(children.map(reply));
}, 60_000);

afterAll(async () => {
    await Promise.all(children.map((child) => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const exited = once(child, 'exit');
        child.kill('SIGKILL');
        return exited;
    }));
    if (work) rmSync(work, { recursive: true, force: true });
    if (compiled) rmSync(compiled, { recursive: true, force: true });
});

it(`gives ${SERVERS} projects started at once their own port, ${ROUNDS} times`, async () => {
    const failures: unknown[] = [];

    for (let round = 0; round < ROUNDS; round++) {
        // Below the OS's ephemeral ports, and a different range in each test file
        const port = 21000 + Math.floor(Math.random() * 8000);
        const roots = children.map((_, i) => {
            const root = join(work, `${round}-${i}`);
            mkdirSync(join(root, 'public'), { recursive: true });
            writeFileSync(join(root, 'app.js'), '');
            return root;
        });

        const results = await Promise.all(children.map((child, i) => ask(child, { root: roots[i], port })));
        await Promise.all(children.map((child) => ask(child, 'close')));

        failures.push(...results.filter((r) => r.error).map((r) => `round ${round}: ${r.error}`));

        const started = results.filter((r) => !r.error);
        expect(new Set(started.map((r) => r.port)).size).toBe(started.length);
        for (const result of started) {
            const host = `${result.port}.vhosty.link`;
            expect(result).toEqual({
                port: result.port,
                configPort: result.port,
                origin: `https://${host}`,
                hmrHost: host,
                allowedHosts: [host],
                hot: `https://${host}`,
            });
        }
    }

    expect(failures).toEqual([]);
}, 120_000);

it('frees the port when a process is killed while holding it', async () => {
    const port = 21000 + Math.floor(Math.random() * 8000);
    const utils = pathToFileURL(join(compiled, 'utils.js')).href;
    const script = `
        const { reserveFreePort } = await import(${JSON.stringify(utils)});
        const { port } = await reserveFreePort(${port});
        process.on('message', () => {}); // stay alive
        process.send(port);
    `;
    const holder = fork('-', [], { execArgv: ['--input-type=module', '-e', script] });
    children.push(holder);

    const held = await reply(holder);
    expect(await findFreePort(held)).toBeGreaterThan(held);

    const exited = once(holder, 'exit');
    holder.kill('SIGKILL');
    await exited;
    expect(await findFreePort(held)).toBe(held);
});
