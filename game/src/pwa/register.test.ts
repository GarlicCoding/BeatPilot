import { describe, expect, it, vi } from 'vitest';
import { registerServiceWorker } from './register';

function fakeNav(impl?: (url: string, o: RegistrationOptions) => Promise<unknown>) {
  const register = vi.fn(impl ?? (async () => ({ scope: '/x/', addEventListener: vi.fn() })));
  return { nav: { serviceWorker: { register, controller: null } } as unknown as Navigator, register };
}

describe('registerServiceWorker', () => {
  it('does nothing outside production', async () => {
    const { nav, register } = fakeNav();
    expect(await registerServiceWorker({ isProd: false, nav, secure: true })).toBeNull();
    expect(register).not.toHaveBeenCalled();
  });

  it('defaults to not registering under vitest (dev/test env)', async () => {
    const { nav, register } = fakeNav();
    expect(await registerServiceWorker({ nav, secure: true })).toBeNull();
    expect(register).not.toHaveBeenCalled();
  });

  it('does nothing when service workers are unsupported', async () => {
    expect(await registerServiceWorker({ isProd: true, nav: {} as Navigator, secure: true })).toBeNull();
    expect(await registerServiceWorker({ isProd: true, nav: undefined, secure: true })).toBeNull();
  });

  it('does nothing in an insecure context', async () => {
    const { nav, register } = fakeNav();
    expect(await registerServiceWorker({ isProd: true, nav, secure: false })).toBeNull();
    expect(register).not.toHaveBeenCalled();
  });

  it('registers sw.js relative to the document base in production', async () => {
    const { nav, register } = fakeNav();
    const reg = await registerServiceWorker({ isProd: true, nav, secure: true });
    expect(reg).not.toBeNull();
    expect(register).toHaveBeenCalledTimes(1);
    const [url, o] = register.mock.calls[0];
    expect(url).toBe(new URL('sw.js', document.baseURI).href);
    expect(o).toEqual({ scope: './' });
  });

  it('swallows registration errors', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { nav } = fakeNav(async () => {
      throw new Error('boom');
    });
    expect(await registerServiceWorker({ isProd: true, nav, secure: true })).toBeNull();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});
