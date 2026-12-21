import { ServiceConfig } from './config';
import { RegistryWebhookBody } from './types';

const WEBHOOK_TIMEOUT_MS = 30_000;
const API_KEY_HEADER = 'x-api-key';

export class WebhookSender {
  constructor(private readonly config: ServiceConfig) {}

  public async send(webhook: string, body: RegistryWebhookBody): Promise<void> {
    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(), WEBHOOK_TIMEOUT_MS);
    try {
      const response = await fetch(webhook, {
        method: 'POST',
        // Arla's webhook only takes an answer that carries arla's own WEBHOOK_API_KEY.
        headers: { 'Content-Type': 'application/json', [API_KEY_HEADER]: this.config.webhookApiKey },
        body: JSON.stringify(body),
        signal: abortController.signal,
      });
      if (!response.ok) {
        throw new Error(`The webhook answered ${response.status}.`);
      }
    } finally {
      clearTimeout(timeout);
    }
  }
}
