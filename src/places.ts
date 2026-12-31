/**
 * The places of a delivery's pieces: the folders only that piece writes while
 * others are at work. Where one is and what a person calls it live here.
 */

/** A folder from the repository's root: no wildcard, no way out of it. */
const PLACE = /^(?!\/)[^*?[\]{}\\]+$/

export function isPlace(value: unknown): value is string {
	if (typeof value !== 'string' || !PLACE.test(value)) {
		return false
	}

	return value
		.replace(/\/$/, '')
		.split('/')
		.every((name) => name !== '' && name !== '.' && name !== '..')
}

/** Whether a path is this folder or something in it. */
export function isInside(path: string, folder: string): boolean {
	const root = folder.replace(/\/+$/, '')

	return path === root || path.startsWith(`${root}/`)
}

/** The first folder of one list that shares a file with the other list. */
export function sharedPlace(
	mine: readonly string[],
	theirs: readonly string[],
): string | undefined {
	return mine.find((place) =>
		theirs.some((other) => isInside(place, other) || isInside(other, place)),
	)
}

const PLATFORMS: Record<string, string> = {
	android: 'Android',
	ios: 'iPhone',
}

function nameOfPlace(place: string): string {
	const [root = '', name = '', ...inner] = place.split('/')
	const platform = [
		name,
		...inner,
	].find((folder) => folder in PLATFORMS)

	if (platform) {
		return PLATFORMS[platform]
	}

	if (root === 'domains' || (root === 'apps' && name === 'api')) {
		return 'API'
	}

	return (root === 'apps' || root === 'packages') && name ? name : place
}

/** `API`, `console`, `iPhone`: what a person calls these folders. */
export function placeLabel(places: readonly string[]): string {
	return [
		...new Set(places.map(nameOfPlace)),
	].join(' + ')
}
