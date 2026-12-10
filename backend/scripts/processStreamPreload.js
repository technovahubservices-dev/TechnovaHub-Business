import { installProcessFatalDiagnostics, installProcessStreamGuards } from '../services/processStreamGuard.js';

// Loaded with Node's --import before server.js/worker.js and their dependency
// graphs, so no startup logger can write before the stream handlers exist.
installProcessStreamGuards();
installProcessFatalDiagnostics();
