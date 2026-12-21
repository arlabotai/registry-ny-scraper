import { phoneParser } from 'arla-core';
import { Agency, Certificate } from './types';

const FIVE_PM_HOUR = 17;

interface AddressBlock {
  name?: string;
  address: string;
  city: string;
  state: string;
  zip: string;
  phone?: string;
}

export function getCertificates(addresses: string[], issuedAt: string[], statusDates: string[], types: string[]): Certificate[] {
  return addresses.map((addressText, index) => {
    const block = getAddressBlock(addressText);
    const issuedAtDate = getDateAtFivePm(issuedAt[index]);
    const statusDate = getDateAtFivePm(statusDates[index]);
    return {
      schoolName: block.name,
      schoolAddress: block.address,
      schoolState: block.state,
      schoolCity: block.city,
      schoolZip: block.zip,
      ...(issuedAtDate && { issuedAt: issuedAtDate }),
      ...(statusDate && { statusDate }),
      ...(block.phone && { phone: block.phone }),
      type: types[index]?.replace(/\t/, ''),
    };
  });
}

export function getAgencies(addresses: string[], datesFrom: string[], datesTo: (string | null)[]): Agency[] {
  return addresses.map((addressText, index) => {
    const block = getAddressBlock(addressText);
    const from = getDateAtFivePm(datesFrom[index]);
    const to = getDateAtFivePm(datesTo[index]);
    return {
      name: block.name,
      address: block.address,
      state: block.state,
      city: block.city,
      zip: block.zip,
      ...(from && { from }),
      ...(to && { to }),
      ...(block.phone && { phone: block.phone }),
    };
  });
}

function getAddressBlock(addressText: string): AddressBlock {
  const lines = addressText.split(/\n/g);
  const name = lines.shift();
  const lastLine = lines[lines.length - 1] ?? '';
  const phoneNumber = phoneParser(lastLine);
  if (phoneNumber || parseInt(lastLine, 10)) {
    lines.pop();
  }

  const [city, stateAndZip] = (lines.pop() ?? '').split(', ');
  if (!stateAndZip) {
    // The address itself stays out of the message: errors go to Slack and Sentry, where only ids are allowed.
    throw new Error(`The Registry listed an address in an unexpected format (${addressText.split(/\n/g).length} lines).`);
  }
  const [state, zip] = stateAndZip.split(/\s/g);

  return { name, address: lines.join(', '), city, state, zip, ...(phoneNumber && { phone: phoneNumber }) };
}

// The scraper in AWS runs in UTC and this PC does not: the day the Registry prints is stamped at 5 PM UTC whatever the local time zone.
function getDateAtFivePm(dateText: string | null | undefined): Date | null {
  if (!dateText) {
    return null;
  }
  const parsed = new Date(dateText);
  return new Date(Date.UTC(parsed.getFullYear(), parsed.getMonth(), parsed.getDate(), FIVE_PM_HOUR));
}
