// Placeholder handler. Validation and enqueueing are built in Phase 6.
import { SERVICE_NAMESPACE } from '@fileforge/shared';

export const handler = async (event: unknown): Promise<void> => {
  console.log(
    JSON.stringify({ service: `${SERVICE_NAMESPACE}-lambda-validate`, msg: 'received event', event }),
  );
};
