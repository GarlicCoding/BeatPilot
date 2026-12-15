// Type-level machinery for the i18n layer. No runtime code.
import type { en } from './en';

export type Locale = 'en' | 'ko';
export const LOCALES: readonly Locale[] = ['en', 'ko'];

/** Every valid message key. Derived from the English catalog. */
export type MessageKey = keyof typeof en;

/** A full catalog for one locale: every key required, no extra keys (object-literal check). */
export type Catalog = { readonly [K in MessageKey]: string };

/** Placeholder names in a template literal type: 'Play {title}' → 'title'. */
export type PlaceholderNames<S extends string> =
  S extends `${string}{${infer P}}${infer Rest}` ? P | PlaceholderNames<Rest> : never;

/** Placeholder names of a message key (from the English template). */
export type MessageParamNames<K extends MessageKey> = PlaceholderNames<(typeof en)[K]>;

export type ParamValue = string | number;

/**
 * Rest-args for t(): no params allowed for messages without placeholders, a params object
 * with exactly the placeholder names required otherwise.
 */
export type MessageArgs<K extends MessageKey> = [MessageParamNames<K>] extends [never]
  ? [params?: undefined]
  : [params: { [P in MessageParamNames<K>]: ParamValue }];
