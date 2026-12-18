import { listen } from './server.ts';
import { start, shutdown } from './manager.ts';

// Bind the port first: if another Foreman already runs, exit before touching any agent session.
listen(() => start());

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    shutdown(); // children are marked so the next start resumes them
    setTimeout(() => process.exit(0), 300);
  });
}
