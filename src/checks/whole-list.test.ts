import { describe, expect, it } from 'vitest'

import type { CheckContext } from '@/types.js'

import { noWholeList } from '@/checks/whole-list.js'

// turystack-proof:pattern-data — every source below is a deliberate violation or its lawful twin, held as data.

const SCREEN =
	'apps/console/src/features/orders/components/order-list/order-list.tsx'
const SWIFT =
	'packages/mobile-ui/ios/MobileUI/Sources/MobileUI/Support/Orders.swift'
const KOTLIN =
	'apps/customer/android/src/main/kotlin/com/acme/customer/orders/Orders.kt'

async function findingsOf(files: Record<string, string>): Promise<string[]> {
	const context: CheckContext = {
		changed: Object.keys(files),
		files: Object.keys(files),
		read: async (file: string) => files[file] ?? '',
		workingDirectory: '/virtual',
	}

	return (await noWholeList.run(context)).violations.map(
		({ line, message }) => `${line}: ${message.split(' — ')[0]}`,
	)
}

const of = (file: string, source: string) =>
	findingsOf({
		[file]: source,
	})

describe('no-whole-list (API-13) on the web', () => {
	it.each([
		[
			'an effect that asks as soon as a page arrives',
			'useEffect(() => {\n  if (waiting) {\n    onLoadMore()\n  }\n}, [loaded, onLoadMore, waiting])',
			'3: an effect asks for the next page as soon as the last one arrives',
		],
		[
			'through the query',
			'useEffect(() => { if (query.hasNextPage) { void query.fetchNextPage() } }, [query])',
			'1: an effect asks for the next page as soon as the last one arrives',
		],
		[
			'a while over fetchNextPage',
			'while (result.hasNextPage) {\n  result = await result.fetchNextPage()\n}',
			'1: a `while` asks for page after page until the list ends',
		],
		[
			'a cursor walked by a do',
			'do {\n  const page = await listOrders.fetch({ next_cursor })\n  next_cursor = page.meta.next_cursor\n} while (next_cursor)',
			'1: a `do` asks for page after page until the list ends',
		],
		[
			'pages counted by a for, whatever its ceiling',
			'for (let page = 1; page <= PAGES_MAX; page += 1) {\n  const read = await listOrders.fetch({ ...params, page })\n  rows.push(...read.data)\n}',
			'1: a `for` asks for page after page until the list ends',
		],
		[
			'every page at once',
			'const { data, meta } = await read(1)\nconst total = meta.total_pages\nconst others = await Promise.all(\n  Array.from({ length: total - 1 }, (_, index) => read(index + 2)),\n)',
			'3: every page of the list is asked at once',
		],
		[
			'the pages by their number',
			'const lists = await Promise.all(pages.map((page) => listOrders.query({ page })))',
			'1: every page of the list is asked at once',
		],
		[
			'a function that calls itself',
			'async function readAll(cursor, all) {\n  const page = await list({ cursor })\n  return page.meta.next_cursor ? readAll(page.meta.next_cursor, [...all, ...page.data]) : all\n}',
			'3: `readAll` calls itself for the page after the one it read, until the list ends',
		],
	])('%s', async (_, source, expected) => {
		expect(await of(SCREEN, source)).toEqual([
			expected,
		])
	})

	it.each([
		[
			'the sentinel of the list',
			'useEffect(() => {\n  const observer = new IntersectionObserver(([entry]) => {\n    if (entry.isIntersecting) {\n      onLoadMore()\n    }\n  })\n}, [onLoadMore])',
		],
		[
			'the hook of the sentinel',
			'useEffect(() => { if (inView) { fetchNextPage() } }, [inView])',
		],
		[
			'the last row of a virtual list',
			'useEffect(() => { if (lastItem.index >= rows.length - 1) { fetchNextPage() } }, [virtualizer.getVirtualItems()])',
		],
		[
			'a gesture',
			'return <List onEndReached={fetchNextPage} action={<Button onClick={() => onLoadMore()} />} />',
		],
		[
			'the infinite query itself',
			'const query = useInfiniteQuery({ getNextPageParam: ({ meta }) => meta.next_cursor, queryFn: ({ pageParam }) => read(pageParam) })',
		],
		[
			'two lists read together',
			'const [plans, fees] = await Promise.all([api.listPlans(), api.listFees()])',
		],
		[
			'a loop over the pages already read',
			'for (const page of query.data.pages) {\n  rows.push(...page.data)\n}',
		],
		[
			'uploads sent one by one',
			'for (const file of files) {\n  await upload(file)\n}',
		],
	])('passes: %s', async (_, source) => {
		expect(await of(SCREEN, source)).toEqual([])
	})

	it('reads no test, no generated file and no backend', async () => {
		const source = 'while (result.hasNextPage) {\n  await fetchNextPage()\n}'

		expect(
			await findingsOf({
				'apps/api/package.json': '{}',
				'apps/api/src/support/provider-pages.ts': source,
				'apps/console/package.json': '{}',
				'apps/console/src/~sdk/clients/order.ts': source,
				[SCREEN.replace('.tsx', '.test.tsx')]: source,
			}),
		).toEqual([])
	})
})

describe('no-whole-list (API-13) on Swift and Kotlin', () => {
	it.each([
		[
			'a repeat over the cursor',
			SWIFT,
			'func readWhole() async throws -> [Item] {\n  var cursor: String?\n  repeat {\n    let page = try await fetch(cursor)\n    whole += items(page)\n    cursor = nextCursor(page)\n  } while cursor != nil\n  return whole\n}',
			'3: a `repeat` asks for page after page until the list ends',
		],
		[
			'a while with a binding',
			SWIFT,
			'while let next = page.nextCursor {\n  page = try await api.listOrders(nextCursor: next)\n}',
			'1: a `while` asks for page after page until the list ends',
		],
		[
			'a function that calls itself',
			SWIFT,
			'func load(after cursor: String?) async throws {\n  let page = try await api.listOrders(cursor)\n  if let next = page.nextCursor { try await load(after: next) }\n}',
			'3: `load` calls itself for the page after the one it read, until the list ends',
		],
		[
			'a task keyed on how many arrived',
			SWIFT,
			'List(rows)\n  .task(id: orders.state.items.count) { if orders.state.hasNextPage { await orders.fetchNextPage() } }',
			'2: the page that arrives asks for the next one',
		],
		[
			'the same behind two names of the project',
			SWIFT,
			'extension InfiniteQuery {\n  var step: [Int] { [state.pages.count] }\n  func readOn() async {\n    guard state.hasNextPage else { return }\n    await fetchNextPage()\n  }\n}\nMap()\n  .task(id: orders.step) { await orders.readOn() }',
			'9: the page that arrives asks for the next one',
		],
		[
			'a do … while of Kotlin',
			KOTLIN,
			'do {\n  val page = fetch(cursor)\n  whole += items(page)\n  cursor = nextCursor(page)\n} while (cursor != null)',
			'1: a `do` asks for page after page until the list ends',
		],
		[
			'an effect keyed on how many arrived',
			KOTLIN,
			'LaunchedEffect(state.items.size) { if (state.hasNextPage) orders.fetchNextPage() }',
			'1: the page that arrives asks for the next one',
		],
		[
			'the state of the list watched',
			KOTLIN,
			'suspend fun InfiniteQuery<*, *>.readOn(): Nothing = state.collect {\n  if (it.hasNextPage) fetchNextPage()\n}',
			'1: the page that arrives asks for the next one',
		],
	])('%s', async (_, file, source, expected) => {
		expect(await of(file, source)).toEqual([
			expected,
		])
	})

	it.each([
		[
			'the end of a page',
			SWIFT,
			'TuryPage(onEndReached: { Task { await orders.fetchNextPage() } })',
		],
		[
			'the last row coming into sight',
			SWIFT,
			'if orders.state.hasNextPage {\n  TuryButton(label: more) { }\n    .task(id: orders.state.items.count) { await orders.fetchNextPage() }\n}',
		],
		[
			'a do … catch',
			SWIFT,
			'do {\n  let page = try await api.listOrders(nextCursor: next)\n} catch {\n  throw error\n}',
		],
		[
			'events as they come',
			SWIFT,
			'for await _ in reached {\n  await orders.fetchNextPage()\n}',
		],
		[
			'an encoder that calls another',
			SWIFT,
			'func encode(to encoder: Encoder) throws {\n  try container.encode(nextCursor, forKey: .nextCursor)\n}',
		],
		[
			'the scroll of a lazy column',
			KOTLIN,
			'LaunchedEffect(listState) {\n  snapshotFlow { listState.firstVisibleItemIndex }.collect { if (it > orders.size - 5) orders.fetchNextPage() }\n}',
		],
		[
			'a loop over what was read',
			KOTLIN,
			'for (page in pages) {\n  rows += page.items\n}',
		],
	])('passes: %s', async (_, file, source) => {
		expect(await of(file, source)).toEqual([])
	})

	it('reads no test, no build and no generated client', async () => {
		const source =
			'while (cursor != null) {\n  cursor = fetch(cursor).nextCursor\n}'

		expect(
			await findingsOf({
				'apps/customer/android/build/generated/Orders.kt': source,
				'apps/customer/android/src/test/kotlin/com/acme/OrdersTest.kt': source,
				'packages/mobile-ui/ios/MobileUI/Sources/Api/~sdk/Orders.swift': source,
			}),
		).toEqual([])
	})
})
