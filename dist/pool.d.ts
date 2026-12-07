/**
 * Sliding-window concurrency pool: unlike chunked `Promise.all(slice)` barriers, a fast
 * item immediately starts the next unit of work instead of waiting for the slowest peer.
 */
export declare function mapLimit<T, R>(items: readonly T[], concurrency: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]>;
export declare function parseSimpleYaml(text: string): Record<string, string | boolean | number | null> | undefined;
