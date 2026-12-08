import { spawn } from 'node:child_process';
import { createServer } from 'vite';
import esbuild from 'esbuild';

async function main() {
  const buildMain = async () => {
    await esbuild.build({
      entryPoints: ['src/main/index.ts'],
      bundle: true,
      platform: 'node',
      target: 'node20',
      format: 'cjs',
      external: ['electron'],
      outfile: 'dist-electron/main.cjs',
    });
    await esbuild.build({
      entryPoints: ['src/preload/index.ts'],
      bundle: true,
      platform: 'node',
      target: 'node20',
      format: 'cjs',
      external: ['electron'],
      outfile: 'dist-electron/preload.cjs',
    });
  };

  await buildMain();

  const server = await createServer({
    configFile: 'vite.config.ts',
  });
  await server.listen();
  const port = server.config.server.port ?? 5179;
  const devUrl = `http://127.0.0.1:${port}`;
  console.log(`[spacefold-desk] renderer ready at ${devUrl}`);

  const electronBin = process.platform === 'win32' ? 'electron.cmd' : 'electron';
  const child = spawn(electronBin, ['.'], {
    stdio: 'inherit',
    env: {
      ...process.env,
      SPACEFOLD_DEV_URL: devUrl,
    },
  });

  child.on('exit', async (code) => {
    await server.close();
    process.exit(code ?? 0);
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
