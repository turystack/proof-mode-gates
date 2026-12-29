/**
 * What a gate concluded. `pending` is deliberate: see {@link CheckResult}. A
 * rung is `n/a` when the change gives it nothing to prove, and `skipped` when it
 * had something and did not run.
 */
export type GateState = 'pass' | 'fail' | 'warn' | 'skipped' | 'pending' | 'n/a'

/** The five kinds of binding a law can name. */
export type GateKind = 'biome' | 'grit' | 'gate' | 'test' | 'manual'

export type Violation = {
	/** Repository-relative path. */
	file: string
	/** 1-indexed, when the check can point at a line. */
	line?: number
	message: string
	/** The law this violates, e.g. `CTL-7`. */
	rule: string
	/** The board task it is about, when it stands on a file every task shares. */
	task?: string
}

/**
 * A structural check's outcome.
 *
 * `pending` exists so a binding that is declared in a skill but not yet
 * implemented here reports as **not checked** rather than as passing. A gate
 * that silently passes what it cannot inspect is the failure this whole system
 * is built to avoid.
 */
export type CheckResult = {
	id: string
	state: GateState
	summary: string
	violations: Violation[]
	/**
	 * The files this run looked at, when the check reads only what changed.
	 * Absent, it read everything its law covers. An exception on a file it did
	 * not read is not judged: nothing was found there because nobody looked.
	 */
	onlyRead?: readonly string[]
}

export type Check = {
	/** The binding a skill's Gate column names, without the `gate:` prefix. */
	id: string
	/** Laws this check enforces, for the report's law coverage. */
	rules: string[]
	run(context: CheckContext): Promise<CheckResult> | CheckResult
}

export type CheckContext = {
	/** Absolute path to the project being gated. */
	workingDirectory: string
	/**
	 * The blueprint's folder, repository-relative (`blueprint`, or
	 * `apps/blueprint` in an older project), when the runner resolved it from
	 * the root `package.json`'s `turystack.blueprint`. Optional: without it a
	 * check resolves it the same way from the files (`blueprintOf`).
	 */
	blueprint?: string
	/** Files changed against the baseline, repository-relative. */
	changed: string[]
	/** Every file the project tracks, repository-relative. */
	files: string[]
	read(file: string): Promise<string>
	/**
	 * A file as the last commit has it, or undefined when it is not there.
	 *
	 * Optional: a context built outside a git repository — or in a test — has
	 * no history, and a check that needs one says so instead of guessing.
	 */
	atHead?(file: string): Promise<string | undefined>
	/** The files a folder had in the last commit. Comes with `atHead`. */
	filesAtHead?(folder: string): Promise<string[]>
}

export type Rung = {
	command: string
	id: string
	name: string
	/** What this rung proves, printed in the report. */
	proves: string
}

export type RungResult = Rung & {
	result: string
	state: GateState
	note?: string
}
