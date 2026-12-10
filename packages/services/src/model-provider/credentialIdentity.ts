/**
 * 直连额度/余额服务的凭据身份原语（DeepSeek/OpenRouter/MiniMax/CommandCode 共用）。
 *
 * 身份 = providerId 对应的当前 API Key 摘要 + 单调递增 revision。摘要只用于比较
 * 身份是否变化，不保存 Key 明文副本，与 OpenCode 用量服务同口径。Key 换人
 * （含非空换非空）时 revision 递增并由调用方清缓存；并发读取中被更新读取
 * 取代的旧读取返回 null，由调用方按 unavailable 处理，不得回写旧结果。
 */
export interface CredentialIdentityState {
  digests: Map<string, string>;
  revisions: Map<string, number>;
  reads: Map<string, number>;
}

export interface ResolvedCredentialIdentity {
  apiKey: string;
  revision: number;
}

export function createCredentialIdentityState(): CredentialIdentityState {
  return { digests: new Map(), revisions: new Map(), reads: new Map() };
}

/** 非安全用途摘要：SHA-256 可用时优先；不可用时回落 FNV-1a（仅比较相等性）。 */
async function credentialDigest(apiKey: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle) {
    try {
      const hash = await subtle.digest("SHA-256", new TextEncoder().encode(apiKey));
      return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join(
        "",
      );
    } catch {
      // 回落到下面的相等性摘要，不影响身份比较语义。
    }
  }
  let hash = 0x811c9dc5;
  for (let index = 0; index < apiKey.length; index += 1) {
    hash ^= apiKey.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return `fnv:${(hash >>> 0).toString(16)}:${apiKey.length}`;
}

export async function resolveCredentialIdentity(
  providerId: string,
  resolveApiKey: (providerId: string) => Promise<string | null>,
  state: CredentialIdentityState,
  onIdentityChanged: () => void,
): Promise<ResolvedCredentialIdentity | null> {
  const read = (state.reads.get(providerId) ?? 0) + 1;
  state.reads.set(providerId, read);
  const apiKey = (await resolveApiKey(providerId))?.trim() ?? "";
  const digest = await credentialDigest(apiKey);
  // 期间有更新的读取已确认过不同凭据：本次结果作废，避免旧身份覆盖新身份。
  if (
    state.reads.get(providerId) !== read &&
    state.digests.has(providerId) &&
    state.digests.get(providerId) !== digest
  ) {
    return null;
  }
  if (state.digests.get(providerId) !== digest) {
    state.digests.set(providerId, digest);
    state.revisions.set(providerId, (state.revisions.get(providerId) ?? 0) + 1);
    onIdentityChanged();
  }
  return { apiKey, revision: state.revisions.get(providerId) ?? 0 };
}
