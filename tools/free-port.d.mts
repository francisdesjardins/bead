/** The shape of `free-port.mjs`, declared beside it for the tests `tsc` type-checks. */

export declare const LOWEST: number;
export declare const HIGHEST: number;
export declare const DRAWS: number;

export declare function isFree(port: number): Promise<boolean>;

export declare function freePortOf(taken: Set<number>): Promise<number>;

export declare function isPortTaken(text: string): boolean;
