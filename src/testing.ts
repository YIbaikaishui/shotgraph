/**
 * `shotgraph/testing` — dependency-free default and mock implementations of every port,
 * plus a ready-made offline port set for demos, tests and prototypes.
 *
 * Nothing here performs network calls or needs API keys.
 */
export type {
  DefaultModelSelector,
  DefaultModelSelectorOptions,
  InMemoryWorkflowStoreOptions,
  JsonFileExporterOptions,
  MockLlmPortOptions,
  MockMediaPortOptions,
  ModelCatalogEntry,
} from './ports/defaults'
export {
  DEFAULT_MODEL_CATALOG,
  InMemoryWorkflowStore,
  JsonFileExporter,
  MockLlmPort,
  MockMediaPort,
  createDefaultModelSelector,
  createJsonFileExporter,
  createMockPorts,
  defaultModelSelector,
} from './ports/defaults'
