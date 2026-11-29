export {
  commentPrefixForLanguage,
  type EditorIntegrationsDependencies,
  prependTestDraftHeader,
  registerEditorIntegrations,
  TEST_DRAFT_HEADER_TEXT,
} from './commands';
export {
  EDITOR_HAS_DIAGNOSTIC_KEY,
  HAS_TERMINAL_OUTPUT_KEY,
  registerEditorContextKeys,
  type TerminalOutputObserverLike,
} from './contextKeys';
export {
  DiagnosticCodeActionProvider,
  EXPLAIN_ERROR_COMMAND,
  FIX_DIAGNOSTIC_COMMAND,
  registerDiagnosticCodeActions,
  selectPrimaryDiagnostic,
} from './diagnosticCodeActions';
