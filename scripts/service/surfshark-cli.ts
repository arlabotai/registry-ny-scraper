/**
 * CLI to switch Surfshark to a US city by hand, with the same config and controller the service uses.
 *   npm run surfshark:switch -- "New York"      connect to a specific city
 *   npm run surfshark:switch                    connect to the next city in the round-robin
 * Runs on the office PC (Windows): it drives the Surfshark app's own UI via PowerShell, so there is nothing to try on macOS.
 */
import { getSurfsharkConfig } from './config';
import { SurfsharkController } from './surfshark';

async function main(): Promise<void> {
  const config = getSurfsharkConfig(process.env);
  const requestedCity = process.argv.slice(2).join(' ').trim();
  const controller = new SurfsharkController(config);

  if (!config.enabled) {
    console.error('[surfshark] SURFSHARK_ENABLED is false; set it to true to switch the VPN.');
    process.exitCode = 1;
    return;
  }

  try {
    if (requestedCity) {
      console.log(`[surfshark] connecting to ${requestedCity}...`);
      await controller.connect(requestedCity);
      console.log(`[surfshark] done: connected to ${requestedCity}.`);
      return;
    }
    const city = await controller.connectToNextCity();
    console.log(`[surfshark] done: connected to ${city}.`);
  } catch (error) {
    console.error(`[surfshark] failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main();
}
