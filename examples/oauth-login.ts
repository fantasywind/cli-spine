// Loopback OAuth login with the built-in provider, then API calls that refresh the token when needed.
import { createMessages, createTranslator, defineNamespace } from 'cli-spine';
import { logout, runLoopbackLogin } from 'cli-spine/auth';
import { oauth2Provider, type OAuth2Credential } from 'cli-spine/auth/oauth2';
import { CredentialStore, flatCodec, freshCredential } from 'cli-spine/credentials';
import { createFileStorage } from 'cli-spine/storage';

const namespace = defineNamespace({ name: 'demo', envPrefix: 'DEMO' });
const storage = createFileStorage(namespace.paths(process.env).configDir);
const translator = createTranslator(namespace.name, createMessages('en'));

const isCredential = (value: unknown): value is OAuth2Credential =>
  typeof value === 'object' &&
  value !== null &&
  typeof (value as OAuth2Credential).accessToken === 'string' &&
  typeof (value as OAuth2Credential).refreshToken === 'string' &&
  typeof (value as OAuth2Credential).expiresAt === 'number';

const store = new CredentialStore<OAuth2Credential>({ storage, codec: flatCodec(isCredential), translator });

const provider = oauth2Provider({
  baseUrl: 'https://mcp.example.com',
  clientName: namespace.clientName,
  scopes: ['read', 'write'],
  ports: [47615, 47616], // registered as redirect URIs http://127.0.0.1:<port>/callback
  loadClientId: async () => {
    const raw = await storage.read('client');
    return raw === null ? undefined : (JSON.parse(raw) as { clientId: string }).clientId;
  },
  saveClientId: async (id) => {
    if (id === undefined) await storage.remove('client');
    else await storage.write('client', JSON.stringify({ clientId: id }));
  },
  translator,
});

export const login = (profile: string): Promise<OAuth2Credential> =>
  runLoopbackLogin({
    provider,
    store,
    profile,
    messages: translator,
    announce: (text) => process.stderr.write(`${text}\n`),
    clientName: namespace.displayName,
    revokePrevious: false,
  });

export const signOut = (profile: string): Promise<{ readonly removed: boolean }> =>
  logout({ provider, store, profile });

/** GET with a fresh token; if the server still answers 401, refresh once more and retry. */
export const get = async (profile: string, url: string): Promise<Response> => {
  const call = (credential: OAuth2Credential): Promise<Response> =>
    fetch(url, { headers: { authorization: `Bearer ${credential.accessToken}` } });
  const credential = await freshCredential(store, profile, provider.refresh);
  const response = await call(credential);
  if (response.status !== 401) return response;
  return call(await freshCredential(store, profile, provider.refresh, { rejected: credential }));
};
