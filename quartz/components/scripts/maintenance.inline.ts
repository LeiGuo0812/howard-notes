import { setupMaintenance } from "../../../admin/maintenance-loader.mjs"

// Register the delegated click before the header is visible. The router's
// initial nav can be delayed by any unrelated page component.
setupMaintenance()
