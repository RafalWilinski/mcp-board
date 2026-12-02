/**
 * The models a Pi agent can be started with, as the board's form offers them: four providers, and for each the
 * few models worth picking, best first. Pi's own registry decides what exists; this list only picks from it.
 * A model this list does not know can still be given as `provider/model-id`.
 */
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { BoardError } from './board.ts';

export interface PiProviderChoice {
  id: string;
  label: string;
  /** Whether Pi has a login or key for it. A model of a provider without one fails every task. */
  loggedIn: boolean;
  models: Array<{ id: string; name: string }>;
}

const SHOWN = 5;

/** Best first. Entries Pi's registry does not have are skipped, and the rest filled from its newest models. */
const PROVIDERS: Array<{ id: string; label: string; best: string[] }> = [
  { id: 'anthropic', label: 'Anthropic', best: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-opus-5', 'claude-haiku-5-5'] },
  { id: 'openai', label: 'OpenAI', best: ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-5.5'] },
  {
    id: 'baseten',
    label: 'Baseten',
    best: ['moonshotai/Kimi-K3.1-Pro', 'deepseek-ai/DeepSeek-V4-Pro-0813', 'zai-org/GLM-5.3', 'deepseek-ai/DeepSeek-V4.1-Flash', 'openai/gpt-oss-120b'],
  },
  { id: 'deepseek', label: 'DeepSeek', best: ['deepseek-v4-pro', 'deepseek-flash'] },
];

let runtime: Promise<ModelRuntime> | undefined;
const pi = () => (runtime ??= ModelRuntime.create());

export async function piModelChoices(): Promise<PiProviderChoice[]> {
  const modelRuntime = await pi();
  return PROVIDERS.map(({ id, label, best }) => {
    const known = modelRuntime.getModels(id);
    const picked = best.map((modelId) => known.find((model) => model.id === modelId)).filter((model) => model !== undefined);
    // Pi lists a provider's models oldest first, more or less: fill up from the end.
    for (const model of [...known].reverse()) {
      if (picked.length >= SHOWN) break;
      if (!picked.includes(model)) picked.push(model);
    }
    return { id, label, loggedIn: modelRuntime.hasConfiguredAuth(id), models: picked.slice(0, SHOWN).map((model) => ({ id: model.id, name: model.name || model.id })) };
  });
}

/** The model, trimmed, if Pi has it and is logged in to its provider. Empty means Pi's own default. */
export async function checkPiModel(wanted: string | undefined): Promise<string | undefined> {
  const model = wanted?.trim();
  if (!model) return undefined;
  const [provider, ...rest] = model.split('/');
  const modelRuntime = await pi();
  if (!provider || rest.length === 0 || !modelRuntime.getModel(provider, rest.join('/'))) {
    throw new BoardError('invalid', `Pi has no model "${model}". Give it as provider/model-id, e.g. anthropic/claude-sonnet-5-5.`);
  }
  if (!modelRuntime.hasConfiguredAuth(provider)) {
    throw new BoardError('invalid', `Pi is not logged in to ${provider}. Run \`pi\` and \`/login\`, or set its API key, then try again.`);
  }
  return model;
}
