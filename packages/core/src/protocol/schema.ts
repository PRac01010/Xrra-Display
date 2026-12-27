import { hasOwn } from '../bytes.ts';

/** A tiny parser kit: untrusted JSON in, typed value out, or a thrown error naming the bad field. */
export type Parser<T> = (v: unknown, path: string) => T;
export type Infer<P> = P extends Parser<infer T> ? T : never;

export class ParseError extends Error {
  override name = 'ParseError';
}
const bad = (path: string, want: string): never => {
  throw new ParseError(`${path}: expected ${want}`);
};

export const str =
  (max: number): Parser<string> =>
  (v, p) =>
    typeof v === 'string' && v.length <= max ? v : bad(p, `string up to ${max}`);

/** Finite number, clamped into range: out-of-range pointer coordinates are normal at screen edges. */
export const num =
  (min: number, max: number): Parser<number> =>
  (v, p) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : bad(p, 'number');

export const int =
  (min: number, max: number): Parser<number> =>
  (v, p) =>
    typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : bad(p, `integer ${min}..${max}`);

export const bool: Parser<boolean> = (v, p) => (typeof v === 'boolean' ? v : bad(p, 'boolean'));

export const oneOf =
  <const T extends readonly string[]>(...values: T): Parser<T[number]> =>
  (v, p) =>
    typeof v === 'string' && values.includes(v) ? v : bad(p, values.join('|'));

export const list =
  <T>(item: Parser<T>, max: number): Parser<T[]> =>
  (v, p) =>
    Array.isArray(v) && v.length <= max ? v.map((x, i) => item(x, `${p}[${i}]`)) : bad(p, `list up to ${max}`);

export interface Optional<T> extends Parser<T | undefined> {
  optional: true;
}
export function opt<T>(p: Parser<T>): Optional<T> {
  const f = ((v: unknown, path: string) => (v === undefined || v === null ? undefined : p(v, path))) as Optional<T>;
  f.optional = true;
  return f;
}

type Shape = Record<string, Parser<unknown>>;
type OptionalKeys<S extends Shape> = { [K in keyof S]: S[K] extends Optional<unknown> ? K : never }[keyof S];
type Out<S extends Shape> = { [K in Exclude<keyof S, OptionalKeys<S>>]: Infer<S[K]> } & {
  [K in OptionalKeys<S>]?: Infer<S[K]>;
};

/** Unknown fields are dropped, so newer peers can add fields without breaking older ones. */
export const obj =
  <S extends Shape>(shape: S): Parser<Out<S>> =>
  (v, p) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return bad(p, 'object');
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(shape)) {
      const value = (shape[k] as Parser<unknown>)((v as Record<string, unknown>)[k], `${p}.${k}`);
      if (value !== undefined) out[k] = value;
    }
    return out as Out<S>;
  };

/** Discriminated union on `tag`. The tag itself is added to each variant. */
export const union =
  <Tag extends string, V extends Record<string, Parser<object>>>(
    tag: Tag,
    variants: V,
  ): Parser<{ [K in keyof V]: { [T in Tag]: K } & Infer<V[K]> }[keyof V]> =>
  (v, p) => {
    if (typeof v !== 'object' || v === null) return bad(p, 'object');
    const kind = (v as Record<string, unknown>)[tag];
    const parse = typeof kind === 'string' && hasOwn(variants, kind) ? variants[kind] : undefined;
    if (!parse) return bad(`${p}.${tag}`, Object.keys(variants).join('|'));
    return { [tag]: kind, ...parse(v, p) } as never;
  };
