import { listen } from './server.ts';
import { start, shutdown } from './manager.ts';

start();
listen();

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    shutdown(); // children are marked so the next start resumes them
    setTimeout(() => process.exit(0), 300);
  });
}
