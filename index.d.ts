import type { components, operations, paths } from "./api.js";

type Method = "get" | "post" | "put" | "patch" | "delete";
export type Link = components["schemas"]["Link"];
export type NewLink = components["schemas"]["NewLink"];

/** The paths that have this method. */
type Path<M extends Method> = { [P in keyof paths]: paths[P][M] extends { responses: unknown } ? P : never }[keyof paths];

/** ZiiZ's API file does not describe these answers, so they are written here from its notes. */
interface Undescribed {
  "/links/export.csv": string;
  "/links/{id}/clicks.csv": string;
  "/links/{id}/qr": Buffer | string;
  "/qr": Buffer | string;
  "/qr/zip": Buffer;
  "/aliases/check": { available: boolean; suggestions?: string[] };
}
type Good<R> = { [S in keyof R & (200 | 201)]: R[S] extends { content: { "application/json": infer T } } ? T : unknown }[keyof R & (200 | 201)];
type Answer<P, O> = P extends keyof Undescribed ? Undescribed[P] : O extends { responses: infer R } ? Good<R> : never;

type Params<O> = O extends { parameters: { path: infer T } } ? { params: T } : {};
type Query<O> = O extends { parameters: { query: infer T } } ? { query: T } : O extends { parameters: { query?: infer T } } ? { query?: T } : {};
type Body<O> = O extends { requestBody: { content: { "application/json": infer B } } }
  ? { body: B }
  : O extends { requestBody?: { content: { "application/json": infer B } } }
    ? { body?: B }
    : {};
type Options<O> = Params<O> & Query<O> & Body<O>;
type Args<T> = {} extends T ? [options?: T] : [options: T];
type Call<P extends Path<M>, M extends Method> = Args<Options<paths[P][M]>>;

export class ZiizError extends Error {
  /** HTTP status. Undefined when there was no answer. */
  status?: number;
  /** ZiiZ's own code, such as "alias_taken", or one of: no_answer, unreadable, invalid_signature, too_old. */
  code?: string;
  /** Use it again with the same link to finish createLink safely. */
  idempotencyKey?: string;
  /** True when the call may have worked anyway. */
  unsure?: boolean;
  /** createLinks: the answers of the batches before the one that failed. */
  results?: LinkResult[];
  body?: any;
  /** Seconds. */
  retryAfter?: number;
}

export type LinkResult = { ok: true; link: Link } | { ok: false; error: string };

export interface ClientOptions {
  apiKey: string;
  baseUrl?: string;
  /** Milliseconds for one try. */
  timeout?: number;
  maxRetries?: number;
  /** Milliseconds before the first repeat. It doubles each time. */
  retryDelay?: number;
}

export class ZiizLink {
  constructor(options: ClientOptions);
  /** Creates one link. A lost answer is asked for again with the same key, so there is never a second link. */
  createLink(link: NewLink, options?: { idempotencyKey?: string }): Promise<Link>;
  /** Creates any number of links, 1000 at a time. One answer for each link, in the same order. */
  createLinks(links: NewLink[]): Promise<LinkResult[]>;
  /** Every link that matches, page after page. */
  links(query?: Omit<NonNullable<operations["listLinks"]["parameters"]["query"]>, "page">): AsyncGenerator<Link, void, void>;
  get<P extends Path<"get">>(path: P, ...options: Call<P, "get">): Promise<Answer<P, paths[P]["get"]>>;
  post<P extends Path<"post">>(path: P, ...options: Call<P, "post">): Promise<Answer<P, paths[P]["post"]>>;
  put<P extends Path<"put">>(path: P, ...options: Call<P, "put">): Promise<Answer<P, paths[P]["put"]>>;
  patch<P extends Path<"patch">>(path: P, ...options: Call<P, "patch">): Promise<Answer<P, paths[P]["patch"]>>;
  delete<P extends Path<"delete">>(path: P, ...options: Call<P, "delete">): Promise<Answer<P, paths[P]["delete"]>>;
}

/** Checks a webhook and returns its event. Throws a ZiizError with code "invalid_signature" or "too_old". */
export function verifyWebhook(
  rawBody: string | Uint8Array,
  headers: Headers | Record<string, string | string[] | undefined>,
  secret: string,
): { id: string; type: string; created_at: string; data: { link?: Link; changes?: Record<string, [unknown, unknown]>; [field: string]: unknown } };
