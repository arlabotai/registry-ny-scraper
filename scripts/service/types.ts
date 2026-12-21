import { RegistryRow } from '../registry/cli';

export enum RegistryCheckStatus {
  Confirmed = 'confirmed',
  Corrected = 'corrected',
  NameDiffers = 'nameDiffers',
  Unconfirmed = 'unconfirmed',
}

export enum NameMatch {
  Same = 'same',
  Partial = 'partial',
  Different = 'different',
}

export interface RegistryCheck {
  status: RegistryCheckStatus;
  read: string;
  number?: string;
  name?: string;
}

export interface RegistryPerson {
  firstName?: string;
  lastName?: string;
}

export interface RegistryNyInput {
  ticketId: string;
  number: string;
  applicantData?: RegistryPerson;
}

export interface Certificate {
  type?: string;
  schoolName?: string;
  schoolAddress: string;
  schoolCity: string;
  schoolState: string;
  schoolZip: string;
  issuedAt?: Date;
  statusDate?: Date;
  phone?: string;
}

export interface Agency {
  name?: string;
  address: string;
  city: string;
  state: string;
  zip: string;
  from?: Date;
  to?: Date;
  phone?: string;
}

export interface RegistryTables {
  type: string[];
  address: string[];
  issuedAt: string[];
  statusDate: string[];
  agencyAddress: string[];
  dateFromRaw: string[];
  validDates: (string | null)[];
  reason: string | null;
}

export interface RegistryNyData {
  number?: string;
  certificates?: Certificate[];
  previousAgencies?: Agency[];
  reason?: string | null;
  error?: string;
  check?: RegistryCheck;
}

export interface RegistryNyOutput {
  data: RegistryNyData;
  result?: { data: RegistryTables };
  ticketId: string;
  region: string;
  file?: string;
}

export interface RegistryLookupOutcome {
  output: RegistryNyOutput;
  printableVersion?: Buffer;
}

export interface RegistryJobData {
  tenant: string;
  stage: string;
  method: string;
  data: RegistryNyInput;
  bucketName: string;
  webhook: string;
  output?: RegistryNyOutput;
  printableVersion?: string;
}

export interface RegistryWebhookBody {
  result?: RegistryNyOutput;
  error?: string;
}

export interface NumberSearch {
  row?: RegistryRow;
  notFound?: string;
}

export interface CheckedSearch {
  number: string;
  found: NumberSearch;
  check?: RegistryCheck;
  error?: string;
}
