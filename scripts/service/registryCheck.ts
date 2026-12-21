import { RegistryRow } from '../registry/cli';
import { NameMatch, RegistryPerson } from './types';

// Digits a photo of a printed certificate is misread between: a blurred 6 reads as 8, a 3 or 0 as 8, a 5 as 6, a 1 as 7.
const LOOKALIKE_DIGIT_PAIRS = new Set(['68', '86', '38', '83', '56', '65', '08', '80', '17', '71']);
const MAX_LOOKALIKE_SWAPS = 2;
// The Registry's name fields take at most 20 characters.
const REGISTRY_NAME_MAX_LENGTH = 20;

export function getDigits(value: string | undefined): string {
  return String(value ?? '').replace(/\D/g, '');
}

// The Registry drops the leading zeros a certificate prints.
export function getNumberAsRead(readNumber: string, candidateNumber: string): string {
  return getDigits(candidateNumber).padStart(getDigits(readNumber).length, '0');
}

export function isLookalike(readNumber: string, candidateNumber: string): boolean {
  const length = Math.max(getDigits(readNumber).length, getDigits(candidateNumber).length);
  const readDigits = getDigits(readNumber).padStart(length, '0');
  const candidateDigits = getDigits(candidateNumber).padStart(length, '0');
  if (!length || readDigits === candidateDigits) {
    return false;
  }

  let swaps = 0;
  for (let position = 0; position < length; position++) {
    if (readDigits[position] === candidateDigits[position]) {
      continue;
    }
    swaps++;
    if (!LOOKALIKE_DIGIT_PAIRS.has(readDigits[position] + candidateDigits[position]) || swaps > MAX_LOOKALIKE_SWAPS) {
      return false;
    }
  }
  return true;
}

// An apostrophe or a digit in a name leaves the Registry's results page unshown.
export function getRegistryName(value: string | undefined): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[^A-Za-z\s-]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, REGISTRY_NAME_MAX_LENGTH)
    .trim();
}

export function getNameMatch(registryName: string, person: RegistryPerson): NameMatch {
  const listedWords = new Set(getNameWords(registryName));
  const firstNameListed = getNameWords(person.firstName).some((word) => listedWords.has(word));
  const lastNameListed = getNameWords(person.lastName).some((word) => listedWords.has(word));
  if (firstNameListed && lastNameListed) {
    return NameMatch.Same;
  }
  return firstNameListed || lastNameListed ? NameMatch.Partial : NameMatch.Different;
}

export function getLookalikeRow(readNumber: string, rows: RegistryRow[], person: RegistryPerson): RegistryRow | null {
  const lookalikeRows = rows.filter((row) => getNameMatch(row.name, person) === NameMatch.Same && isLookalike(readNumber, row.number));
  const distinctNumbers = new Set(lookalikeRows.map((row) => getDigits(row.number).replace(/^0+/, '')));
  return distinctNumbers.size === 1 ? lookalikeRows[0] : null;
}

function getNameWords(value: string | undefined): string[] {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[^A-Za-z\s'-]/g, '')
    .replace(/'/g, '')
    .toUpperCase()
    .split(/[\s-]+/)
    .filter((word) => word.length > 1);
}
