/** The fake model: serves the script in `NC_MODEL_SCRIPT` (a JSON list of turns) on a free port, until stopped. */
import { readFileSync } from 'node:fs';

import { startFakeModel } from '../fake-model.js';
import type { ScriptedTurn } from '../fake-model.js';
import { env, say } from '../log.js';

const script = JSON.parse(readFileSync(env('NC_MODEL_SCRIPT'), 'utf8')) as ScriptedTurn[];
const model = await startFakeModel(script);
say('model_ready', { base_url: model.baseUrl });
process.once('SIGTERM', () => {
  void model.close().then(() => process.exit(0));
});
