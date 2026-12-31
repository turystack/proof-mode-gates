import type { Check, CheckContext, CheckResult } from '@/types.js'

import { aclCoverage } from '@/checks/acl-coverage.js'
import { ACTION_DECISION_CHECKS } from '@/checks/action-decisions.js'
import { actionOutcome } from '@/checks/action-outcome.js'
import { actionPermission } from '@/checks/action-permission.js'
import { apiSourceShape } from '@/checks/api-source-shape.js'
import { noCrossAppImport } from '@/checks/app-boundary.js'
import { audienceLists } from '@/checks/audience-lists.js'
import { auditActorFromEnvelope } from '@/checks/audit-actor.js'
import { BACKEND_BOUNDARY_CHECKS } from '@/checks/backend-boundaries.js'
import { BACKEND_EVENT_CHECKS } from '@/checks/backend-events.js'
import { BACKEND_STRUCTURE_CHECKS } from '@/checks/backend-structure.js'
import { barrelInternals } from '@/checks/barrel-internals.js'
import { barrelShape } from '@/checks/barrel-shape.js'
import { BOARD_CHECKS } from '@/checks/board.js'
import { brandSingleSource } from '@/checks/brand-single-source.js'
import { childEntity } from '@/checks/child-entity.js'
import { CODE_TEXT_CHECKS } from '@/checks/code-text.js'
import { componentFiles } from '@/checks/component-files.js'
import { contractEntityFields } from '@/checks/contract-entity-fields.js'
import { contractEntityName } from '@/checks/contract-entity-name.js'
import { CONTRACT_FIRST_CHECKS } from '@/checks/contract-first.js'
import { contractNoDesignState } from '@/checks/contract-no-design-state.js'
import { CONTRACT_RUN_CHECKS } from '@/checks/contract-run.js'
import { contractText } from '@/checks/contract-text.js'
import { CONTRACT_CHECKS } from '@/checks/contracts.js'
import { controllerReader } from '@/checks/controller-reader.js'
import { controllerTag } from '@/checks/controller-tag.js'
import {
	applyExceptions,
	declaredExceptions,
} from '@/checks/declared-exceptions.js'
import { deleteReturnsRecord } from '@/checks/delete-returns-record.js'
import { DELIVERY_CHECKS } from '@/checks/delivery.js'
import { deliveryParts } from '@/checks/delivery-parts.js'
import { DERIVATION_CHECKS } from '@/checks/derivation.js'
import { directImports } from '@/checks/direct-imports.js'
import { docsReferenceInSync } from '@/checks/docs-reference-in-sync.js'
import { DOCS_SHAPE_CHECKS } from '@/checks/docs-shape.js'
import { domainAnatomy } from '@/checks/domain-anatomy.js'
import { DOMAIN_SOURCE_CHECKS } from '@/checks/domain-sources.js'
import { noDummyWriteLock } from '@/checks/dummy-write-lock.js'
import { EMAIL_EVENT_CHECKS } from '@/checks/email-events.js'
import { entitySchemaPrefix } from '@/checks/entity-schema-prefix.js'
import { envNames } from '@/checks/env-names.js'
import { eventIdentifierFromFact } from '@/checks/event-identifier-from-fact.js'
import { findByIdOrThrow } from '@/checks/find-by-id-or-throw.js'
import { folderShape } from '@/checks/folder-shape.js'
import { FRONTEND_STRUCTURE_CHECKS } from '@/checks/frontend-structure.js'
import { generatedUntouched } from '@/checks/generated-untouched.js'
import { noHandMadeId } from '@/checks/hand-made-id.js'
import { HARNESS_CHECKS } from '@/checks/harness.js'
import { noInfraDefense } from '@/checks/infra-defense.js'
import { inlineResource } from '@/checks/inline-resource.js'
import { LIBRARY_CATALOG_CHECKS } from '@/checks/library-catalog.js'
import { listPaginated } from '@/checks/list-paginated.js'
import { noReadInLoop } from '@/checks/loop-reads.js'
import { MEMORY_LIST_CHECKS } from '@/checks/memory-lists.js'
import { MOBILE_CHECKS } from '@/checks/mobile.js'
import { modelFieldOrder } from '@/checks/model-field-order.js'
import { MODEL_NAMING_CHECKS } from '@/checks/model-naming.js'
import { NAMING_CHECKS } from '@/checks/naming.js'
import { nextActionVariants } from '@/checks/next-action-variants.js'
import { OBSERVABILITY_CHECKS } from '@/checks/observability.js'
import { oneCatalogue } from '@/checks/one-catalogue.js'
import { OPERATION_NAMING_CHECKS } from '@/checks/operation-naming.js'
import { ORCHESTRATION_CHECKS } from '@/checks/orchestration.js'
import { pagePermissionsComplete } from '@/checks/page-permissions.js'
import { pipelineInSync } from '@/checks/pipeline-in-sync.js'
import { PLACEMENT_CHECKS } from '@/checks/placement.js'
import { PRIMITIVE_CHECKS } from '@/checks/primitives.js'
import { publishInTransaction } from '@/checks/publish-in-transaction.js'
import { noRawSqlFilter } from '@/checks/raw-sql-filter.js'
import { recordPredicateNames } from '@/checks/record-predicate-names.js'
import { requiredPort } from '@/checks/required-port.js'
import { RESILIENCE_CHECKS } from '@/checks/resilience.js'
import { retryAfterGate } from '@/checks/retry-after.js'
import { routeAccess } from '@/checks/route-access.js'
import { routeOperationId } from '@/checks/route-operation-id.js'
import { routeOrder } from '@/checks/route-order.js'
import { routeShape } from '@/checks/route-shape.js'
import { routeTagEntity } from '@/checks/route-tag-entity.js'
import { rowOpensDetails } from '@/checks/row-opens-details.js'
import { runConsistent } from '@/checks/run-consistent.js'
import { SCOPED_CHECKS } from '@/checks/scoped.js'
import { SCREEN_COMPOSITION_CHECKS } from '@/checks/screen-composition.js'
import { SCREEN_READ_CHECKS } from '@/checks/screen-reads.js'
import { SEARCH_CHECKS } from '@/checks/search.js'
import { SECURITY_CHECKS } from '@/checks/security.js'
import { SEED_DATA_CHECKS } from '@/checks/seed-data.js'
import { axesPublished, slotsNamed } from '@/checks/slots.js'
import { streamHandlerIdempotent } from '@/checks/stream-handler-idempotent.js'
import { tableReaders } from '@/checks/table-readers.js'
import { tableSort } from '@/checks/table-sort.js'
import { testBindings } from '@/checks/test-bindings.js'
import { TEST_HONESTY_CHECKS } from '@/checks/test-honesty.js'
import { testNamesEnglish } from '@/checks/test-names-english.js'
import { TEST_PLACEMENT_CHECKS } from '@/checks/test-placement.js'
import { TEST_WRITING_CHECKS } from '@/checks/test-writing.js'
import { TESTING_CHECKS } from '@/checks/testing.js'
import { themeBehaviour } from '@/checks/theme-behaviour.js'
import { thinRoute } from '@/checks/thin-route.js'
import { uiContentMirror } from '@/checks/ui-content-mirror.js'
import { noUndefinedSpread } from '@/checks/undefined-spread.js'
import { unfilled } from '@/checks/unfilled.js'
import { updatedEventFromEntityChanges } from '@/checks/updated-event-from-entity-changes.js'
import { USE_CASE_CONTEXT_CHECKS } from '@/checks/use-case-context.js'
import { useCaseOptions } from '@/checks/use-case-options.js'
import { utilsHandMade } from '@/checks/utils-hand-made.js'
import { variablesCamelCase } from '@/checks/variables-camel-case.js'
import {
	environmentExampleVersioned,
	proofNotVersioned,
} from '@/checks/versioned-files.js'
import { webhookThroughQueue } from '@/checks/webhook-queue.js'
import { noWholeList } from '@/checks/whole-list.js'
import { WORKERS_NAMING_CHECKS } from '@/checks/workers-naming.js'
import { writeOperationEffects } from '@/checks/write-operation-effects.js'
import { writeResultNames } from '@/checks/write-result-names.js'

/** Every `gate:` binding that has a real implementation. */
export const CHECKS: Check[] = [
	aclCoverage,
	actionOutcome,
	actionPermission,
	apiSourceShape,
	audienceLists,
	auditActorFromEnvelope,
	axesPublished,
	barrelInternals,
	barrelShape,
	brandSingleSource,
	childEntity,
	componentFiles,
	contractEntityFields,
	contractEntityName,
	contractNoDesignState,
	contractText,
	controllerReader,
	controllerTag,
	deleteReturnsRecord,
	deliveryParts,
	directImports,
	docsReferenceInSync,
	domainAnatomy,
	entitySchemaPrefix,
	environmentExampleVersioned,
	envNames,
	eventIdentifierFromFact,
	findByIdOrThrow,
	folderShape,
	generatedUntouched,
	inlineResource,
	listPaginated,
	modelFieldOrder,
	nextActionVariants,
	noCrossAppImport,
	noDummyWriteLock,
	noHandMadeId,
	noRawSqlFilter,
	noReadInLoop,
	noUndefinedSpread,
	noWholeList,
	oneCatalogue,
	pagePermissionsComplete,
	pipelineInSync,
	proofNotVersioned,
	publishInTransaction,
	recordPredicateNames,
	requiredPort,
	retryAfterGate,
	routeOperationId,
	routeAccess,
	routeOrder,
	routeShape,
	routeTagEntity,
	rowOpensDetails,
	runConsistent,
	slotsNamed,
	streamHandlerIdempotent,
	tableReaders,
	tableSort,
	testBindings,
	testNamesEnglish,
	themeBehaviour,
	thinRoute,
	unfilled,
	updatedEventFromEntityChanges,
	useCaseOptions,
	writeOperationEffects,
	writeResultNames,
	...ACTION_DECISION_CHECKS,
	...BACKEND_BOUNDARY_CHECKS,
	...BACKEND_EVENT_CHECKS,
	...EMAIL_EVENT_CHECKS,
	...BACKEND_STRUCTURE_CHECKS,
	...BOARD_CHECKS,
	...CODE_TEXT_CHECKS,
	...CONTRACT_CHECKS,
	...CONTRACT_FIRST_CHECKS,
	...CONTRACT_RUN_CHECKS,
	...TEST_WRITING_CHECKS,
	...DELIVERY_CHECKS,
	...DERIVATION_CHECKS,
	...DOCS_SHAPE_CHECKS,
	...DOMAIN_SOURCE_CHECKS,
	...OPERATION_NAMING_CHECKS,
	...ORCHESTRATION_CHECKS,
	...FRONTEND_STRUCTURE_CHECKS,
	...HARNESS_CHECKS,
	...LIBRARY_CATALOG_CHECKS,
	...MEMORY_LIST_CHECKS,
	...MOBILE_CHECKS,
	...MODEL_NAMING_CHECKS,
	...NAMING_CHECKS,
	...OBSERVABILITY_CHECKS,
	...PLACEMENT_CHECKS,
	...PRIMITIVE_CHECKS,
	...RESILIENCE_CHECKS,
	noInfraDefense,
	...SCOPED_CHECKS,
	...SCREEN_COMPOSITION_CHECKS,
	...SCREEN_READ_CHECKS,
	...SEARCH_CHECKS,
	...SEED_DATA_CHECKS,
	uiContentMirror,
	...SECURITY_CHECKS,
	...TEST_PLACEMENT_CHECKS,
	...TEST_HONESTY_CHECKS,
	...TESTING_CHECKS,
	...USE_CASE_CONTEXT_CHECKS,
	utilsHandMade,
	variablesCamelCase,
	webhookThroughQueue,
	...WORKERS_NAMING_CHECKS,
].sort((left, right) => left.id.localeCompare(right.id))

/**
 * Two checks answering to the same id is a silent overwrite: whichever one the
 * registry happens to reach second decides what that binding means. Assembling
 * the list from ten modules makes that easy to do by accident, so the assembly
 * refuses rather than picking one.
 */
const duplicates = CHECKS.map((check) => check.id).filter(
	(id, index, ids) => ids.indexOf(id) !== index,
)

if (duplicates.length > 0) {
	throw new Error(
		`duplicate gate id(s): ${[
			...new Set(duplicates),
		].join(', ')}`,
	)
}

/**
 * Bindings the skills declare and this runner does not implement yet.
 *
 * They are listed rather than omitted, and they report `pending` rather than
 * `pass`. The difference matters: a report that silently drops what it cannot
 * check is a report claiming coverage it does not have, which is exactly the
 * failure the `manual` class exists to avoid on the other side.
 */
export function pendingChecks(declared: string[]): CheckResult[] {
	const implemented = new Set(CHECKS.map((check) => check.id))

	return declared
		.filter((id) => !implemented.has(id))
		.sort()
		.map((id) => ({
			id,
			state: 'pending' as const,
			summary: 'declared by a skill, not implemented by this runner yet',
			violations: [],
		}))
}

/** The ids no check of this runner answers to: a typo in `--only`, or a gate of a newer version. */
export function unknownChecks(ids: readonly string[]): string[] {
	const implemented = new Set(CHECKS.map((check) => check.id))

	return ids.filter((id) => !implemented.has(id))
}

/** The id an unreadable `turystack.exceptions` reports under. */
const DECLARED_EXCEPTIONS = 'declared-exceptions'

export async function runChecks(
	context: CheckContext,
	only?: string[],
): Promise<CheckResult[]> {
	const selected = only
		? CHECKS.filter((check) => only.includes(check.id))
		: CHECKS

	const results: CheckResult[] = []
	const declared = await declaredExceptions(context)

	if (declared.problems.length > 0) {
		results.push({
			id: DECLARED_EXCEPTIONS,
			state: 'fail',
			summary: `${declared.problems.length} finding(s) in turystack.exceptions`,
			violations: declared.problems.map((message) => ({
				file: 'package.json',
				message,
				rule: DECLARED_EXCEPTIONS,
			})),
		})
	}

	// One check that throws reports itself as failed, and the rest still run:
	// a bad value in one file must not turn the whole structure rung into a
	// stack trace that hides every other finding.
	for (const check of selected) {
		try {
			results.push(
				applyExceptions(
					await check.run(context),
					declared,
					check.rules[0] ?? check.id,
				),
			)
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error)

			results.push({
				id: check.id,
				state: 'fail',
				summary: `the check stopped on an error before it could conclude: ${reason}`,
				violations: [
					{
						file: '.',
						message: `gate:${check.id} could not run to the end — ${reason}; whatever it would have found is unknown, which is not a pass`,
						rule: check.rules[0] ?? check.id,
					},
				],
			})
		}
	}

	return results.sort((left, right) => left.id.localeCompare(right.id))
}
