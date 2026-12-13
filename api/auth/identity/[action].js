import { createIdentityRoutes } from '../../_lib/identity/routes.js';

/**
 * /api/auth/identity/<action>: status | start | link-start | link-state | unlink | callback.
 * Entirely inert unless ANCLORA_IDENTITY_MODE is `qa` or `on` and fully configured.
 */
export default createIdentityRoutes();
