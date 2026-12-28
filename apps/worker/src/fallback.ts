import { HEADER_TIMEOUT_MS, ProviderError, type ChatMessage, type CompleteOptions, type LLMProvider } from './providers/types';

export interface FallbackResult {
  provider: LLMProvider;
  stream: ReadableStream<string>;
  /** Erreurs des fournisseurs essayés avant celui qui a répondu. */
  failures: string[];
}

/**
 * Modèles au quota épuisé (429), surchargés (503) ou trop lents (504) : ils passent en fin de liste pendant un moment, pour ne pas
 * perdre un aller-retour à chaque tour. Mémoire propre à l'instance du Worker (remise à zéro au redémarrage).
 */
const exhausted = new Map<string, number>();
const DEFAULT_COOLDOWN_MS = 120_000;
/** Délai laissé à un modèle pour produire son premier texte quand un autre peut prendre le relais. */
export const DEFAULT_ATTEMPT_TIMEOUT_MS = 12_000;
const COOLDOWN_STATUSES = new Set([429, 503, 504]);
/** Modèle retiré ou inconnu chez le fournisseur (410, 404) : inutile de le réessayer avant longtemps. */
const GONE_STATUSES = new Set([404, 410]);
const GONE_COOLDOWN_FACTOR = 30;

export function resetQuotaMemory(): void {
  exhausted.clear();
}

const keyOf = (p: LLMProvider) => `${p.name}/${p.model}`;

/** Ordre d'essai : modèles disponibles d'abord, puis ceux en pause de quota (du plus ancien au plus récent). */
export function orderByQuota(providers: LLMProvider[], now = Date.now()): LLMProvider[] {
  const ready: LLMProvider[] = [];
  const cooling: Array<[LLMProvider, number]> = [];
  for (const p of providers) {
    const until = exhausted.get(keyOf(p));
    if (until !== undefined && until > now) cooling.push([p, until]);
    else {
      if (until !== undefined) exhausted.delete(keyOf(p));
      ready.push(p);
    }
  }
  return [...ready, ...cooling.sort((a, b) => a[1] - b[1]).map(([p]) => p)];
}

/**
 * Lance un modèle et attend son premier morceau de texte. Un modèle muet au bout du délai (504) ou une
 * réponse vide (502) lève une erreur : tant que rien n'est parti vers le joueur, on peut encore basculer.
 */
async function startStream(provider: LLMProvider, messages: ChatMessage[], options: CompleteOptions, timeoutMs: number): Promise<ReadableStream<string>> {
  const controller = new AbortController();
  const outer = options.signal;
  const onAbort = () => controller.abort(outer?.reason);
  if (outer?.aborted) onAbort();
  else outer?.addEventListener('abort', onAbort, { once: true });

  let timer!: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new ProviderError(`${provider.name} trop lent (aucun texte après ${Math.round(timeoutMs / 1000)} s)`, 504, provider.name));
      controller.abort();
    }, timeoutMs);
  });
  const first = (async () => {
    const reader = (await provider.complete(messages, { ...options, signal: controller.signal })).getReader();
    if (controller.signal.aborted) {
      await reader.cancel().catch(() => {});
      throw new ProviderError(`${provider.name} : requête abandonnée`, 0, provider.name);
    }
    const chunk = await reader.read();
    if (chunk.done) throw new ProviderError(`${provider.name} : réponse vide`, 502, provider.name);
    return { reader, text: chunk.value };
  })();

  try {
    const { reader, text } = await Promise.race([first, timeout]);
    return new ReadableStream<string>({
      start: (c) => c.enqueue(text),
      async pull(c) {
        const { value, done } = await reader.read();
        if (done) c.close();
        else c.enqueue(value);
      },
      cancel: (reason) => reader.cancel(reason),
    });
  } catch (e) {
    outer?.removeEventListener('abort', onAbort);
    controller.abort();
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Essaie les fournisseurs dans l'ordre ; bascule sur le suivant en cas d'erreur 429, 5xx ou réseau,
 * de réponse vide ou de lenteur. Le dernier de la liste a droit à un délai plus long : il n'y a plus de secours.
 * Une erreur non récupérable (400, 401…) est aussi contournée, mais elle est signalée.
 */
export async function completeWithFallback(
  providers: LLMProvider[],
  messages: ChatMessage[],
  options: CompleteOptions,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  attemptTimeoutMs = DEFAULT_ATTEMPT_TIMEOUT_MS,
): Promise<FallbackResult> {
  const failures: string[] = [];
  let lastError: ProviderError | null = null;
  const ordered = orderByQuota(providers);
  for (const [i, provider] of ordered.entries()) {
    const timeoutMs = i === ordered.length - 1 ? Math.max(attemptTimeoutMs, HEADER_TIMEOUT_MS) : attemptTimeoutMs;
    try {
      const stream = await startStream(provider, messages, options, timeoutMs);
      exhausted.delete(keyOf(provider));
      return { provider, stream, failures };
    } catch (e) {
      if (options.signal?.aborted) throw e; // le joueur est parti : inutile d'essayer les autres
      const err = e instanceof ProviderError ? e : new ProviderError((e as Error).message, 0, provider.name);
      if (COOLDOWN_STATUSES.has(err.status)) exhausted.set(keyOf(provider), Date.now() + cooldownMs);
      else if (GONE_STATUSES.has(err.status)) exhausted.set(keyOf(provider), Date.now() + cooldownMs * GONE_COOLDOWN_FACTOR);
      failures.push(`${provider.name} ${provider.model}: ${err.status || 'réseau'}`);
      lastError = err;
    }
  }
  const status = lastError?.status && lastError.status !== 0 ? (lastError.retryable ? 503 : 502) : 503;
  throw new ProviderError(
    providers.length ? `Aucun fournisseur d'IA disponible (${failures.join(', ')})` : "Aucun fournisseur d'IA n'est configuré sur le relais",
    status,
    'relais',
  );
}
