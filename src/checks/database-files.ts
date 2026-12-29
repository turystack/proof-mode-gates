/**
 * Where a project declares its tables and the values of their columns: one
 * `database.schema.ts` with one `database.enums.ts`, or a file per domain,
 * `schema/<domain>.ts` beside `schema/<domain>.enums.ts`. Every gate that
 * reads either asks here, so a new layout is learned once.
 */

const SCHEMA =
	/(?:^|\/)packages\/[^/]+\/src\/(?:[^/]*\.schema|schema\/(?:[^/]+\/)*[^/]+)\.ts$/

const ENUMS =
	/(?:^|\/)packages\/[^/]+\/src\/(?:database|schema\/(?:[^/]+\/)*[^/]+)\.enums\.ts$/

/** A file that may declare tables. */
export function isDatabaseSchema(file: string): boolean {
	return SCHEMA.test(file) && !/\.(?:enums|test)\.ts$/.test(file)
}

/** A file that declares the closed set of a column. */
export function isDatabaseEnums(file: string): boolean {
	return ENUMS.test(file)
}
