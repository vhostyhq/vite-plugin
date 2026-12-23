// One project's dev server, in its own process. Driven over IPC by race.test.ts:
// { root, port } starts a server, 'close' stops it.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import laravel from 'laravel-vite-plugin';
import { createServer } from 'vite';

const { default: vhosty } = await import(process.argv[2]);
let server;

async function start({ root, port }) {
    const hotFile = join(root, 'public', 'hot');
    server = await createServer({
        root,
        configFile: false,
        envFile: false,
        logLevel: 'silent',
        plugins: [
            vhosty({ domain: 'vhosty.link', port, configPath: '/nonexistent/vhosty/config' }),
            laravel({ input: ['app.js'], hotFile, refresh: false }),
        ],
    });
    await server.listen();

    const { port: configPort, origin, hmr, allowedHosts } = server.config.server;
    return {
        port: server.httpServer.address().port,
        configPort,
        origin,
        hmrHost: hmr.host,
        // Vite adds its own host to the list, and repeats entries
        allowedHosts: [...new Set(allowedHosts)].filter((host) => host !== '127.0.0.1'),
        hot: existsSync(hotFile) ? readFileSync(hotFile, 'utf8').trim() : undefined,
    };
}

process.on('message', async (message) => {
    try {
        if (message === 'close') {
            await server?.close();
            server = undefined;
            process.send({ closed: true });
        } else {
            process.send(await start(message));
        }
    } catch (err) {
        process.send({ error: err.message });
    }
});
process.on('disconnect', () => process.exit());
process.send({ ready: true });
