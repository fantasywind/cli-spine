import { describe, expect, it } from 'vitest';
import { createMessages, createTranslator, format, type Messages } from './index.js';

describe('i18n', () => {
  it('both locales have the same keys and no empty string', () => {
    const en = createMessages('en');
    const zh = createMessages('zh-TW');
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort());
    expect(Object.values(en).every((text) => text.length > 0)).toBe(true);
    expect(Object.values(zh).every((text) => text.length > 0)).toBe(true);
  });

  it('both locales use the same placeholders per key', () => {
    const en = createMessages('en');
    const zh = createMessages('zh-TW');
    const names = (text: string): string[] => [...text.matchAll(/\{([A-Za-z]+)\}/g)].map((m) => m[1] ?? '').sort();
    for (const key of Object.keys(en) as (keyof typeof en)[]) expect(names(zh[key]), key).toEqual(names(en[key]));
  });

  it('formats placeholders and fills {cli}', () => {
    expect(format('a {x} {y}', { x: 1 })).toBe('a 1 {y}');
    const t = createTranslator('tool', createMessages('en', { 'auth.notLoggedIn': 'Log in with {cli} login' }));
    expect(t.t('auth.notLoggedIn')).toBe('Log in with tool login');
  });
});

describe('message overrides', () => {
  it('keeps the built-in string when an override is undefined', () => {
    const overrides = { 'auth.openUrl': undefined } as unknown as Partial<Messages>;
    expect(createMessages('en', overrides)['auth.openUrl']).toBe(createMessages('en')['auth.openUrl']);
  });
});
