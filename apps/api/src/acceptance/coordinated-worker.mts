import type { AcceptanceSlot } from './slot-coordinator.mts';
import { admitAcceptanceSlot } from './worker.mts';

export { AcceptanceSlot } from './slot-coordinator.mts';

interface CoordinatorDispatchEnv {
  readonly SLOT_COORDINATOR: DurableObjectNamespace<AcceptanceSlot>;
  readonly OPEN_METEO_LIVE?: string;
  readonly ACCEPTANCE_START_UTC?: string;
  readonly ACCEPTANCE_EXPIRY_UTC?: string;
}

export function createCoordinatedHandler(now = Date.now) {
  return async (controller: ScheduledController, env: CoordinatorDispatchEnv) => {
    if (env.OPEN_METEO_LIVE !== 'false') {
      console.info('fdf4_acceptance_rejected', { reason: 'coordinator_requires_disabled_provider' });
      return;
    }
    const started = now();
    const slot = admitAcceptanceSlot(controller, env, started);
    if (slot === undefined) return;
    const coordinator = env.SLOT_COORDINATOR.getByName(String(slot));
    if (await coordinator.admit({ slot, started })) {
      await Promise.all([coordinator.deliver(0), coordinator.deliver(1)]);
    }
  };
}

export default { scheduled: createCoordinatedHandler() } satisfies ExportedHandler<CoordinatorDispatchEnv>;
