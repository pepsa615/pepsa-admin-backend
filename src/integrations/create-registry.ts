import type { AppConfig } from '../core/config.js';
import { BusinessAsAServiceAdapter } from './business-as-a-service/index.js';
import { PepsaOrderAdapter } from './pepsa-order/index.js';
import { PepsaPaymentAdapter } from './pepsa-payment/index.js';
import { VendorAdapter, type ExternalPartnerRecord } from './vendor/index.js';
import { RiderAdapter } from './rider/index.js';
import { CustomerAdapter } from './customer/index.js';
import { PlatformAdapterRegistry } from './registry.js';

export function createAdapterRegistry(config: AppConfig) {
  const adapters = new PlatformAdapterRegistry();
  adapters.register(
    new BusinessAsAServiceAdapter(
      config.businessService.baseUrl,
      config.businessService.timeoutMs,
      config.businessService.audience,
      config.actorSigningSecret,
      config.businessService.retryAttempts,
      config.businessService.circuitFailureThreshold,
      config.businessService.circuitOpenMs,
    ),
  );
  const orderAdapter = new PepsaOrderAdapter(
    config.orderService.baseUrl,
    config.orderService.timeoutMs,
    config.orderService.audience,
    config.actorSigningSecret,
    config.orderService.retryAttempts,
    config.orderService.circuitFailureThreshold,
    config.orderService.circuitOpenMs,
  );
  adapters.register(orderAdapter);
  adapters.register(
    new PepsaPaymentAdapter(
      config.paymentService.baseUrl,
      config.paymentService.timeoutMs,
      config.paymentService.audience,
      config.actorSigningSecret,
      config.paymentService.retryAttempts,
      config.paymentService.circuitFailureThreshold,
      config.paymentService.circuitOpenMs,
    ),
  );
  adapters.register(
    new VendorAdapter(
      config.vendorService.baseUrl,
      config.vendorService.timeoutMs,
      config.vendorService.audience,
      config.actorSigningSecret,
      config.vendorService.retryAttempts,
      config.vendorService.circuitFailureThreshold,
      config.vendorService.circuitOpenMs,
      // External partner orders/settlements are validated against the
      // order-inflow partner registry before the vendor call. This is a
      // system validation read (order.partners.read), not an actor grant:
      // the actor is already authorized for the vendor operation itself.
      async (partnerId, operation) =>
        orderAdapter.execute<ExternalPartnerRecord>({
          operation: 'partners-get',
          method: 'GET',
          actor: { ...operation.actor, permissions: ['order.partners.read'] },
          payload: { partnerId },
        }),
    ),
  );
  adapters.register(
    new CustomerAdapter(
      config.customerService.baseUrl,
      config.customerService.timeoutMs,
      config.customerService.audience,
      config.actorSigningSecret,
    ),
  );
  adapters.register(
    new RiderAdapter(
      config.riderService.baseUrl,
      config.riderService.apiToken,
      config.riderService.timeoutMs,
    ),
  );
  return adapters;
}
