// Plugin de gates do projeto, descoberto por todo worktree em .opencode/plugins/.
// O núcleo fica em .claude/hooks/plugin-opencode.js para ser testável com node --test.
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { instalar } = require('../../.claude/hooks/plugin-opencode.js');

export default {
  id: 'phati.gates',
  async setup(ctx) {
    return instalar(ctx);
  },
};
