import { S3service } from 'arla-core';
import AWS from 'aws-sdk';
import { ServiceConfig } from './config';

const STAGE_NAME = 'registry';

export class RegistryFileStore {
  constructor(private readonly config: ServiceConfig) {}

  /** Same key and file name the scraper in AWS gives the printable version: ats/<ticketId>/<number>_registry_<date>.pdf */
  public async upload(bucketName: string, ticketId: string, number: string, file: Buffer): Promise<string> {
    const fileName = `${number}_${STAGE_NAME}_${this.getDateTimeSuffix(new Date())}.pdf`;
    // The MFA session in ~/.aws/credentials is renewed every few hours: the profile is read again before each upload.
    AWS.config.update({
      region: this.config.awsRegion,
      credentials: new AWS.SharedIniFileCredentials({ profile: this.config.awsProfile }),
    });
    await new S3service(bucketName).upload(file, `ats/${ticketId}/${fileName}`);
    return fileName;
  }

  private getDateTimeSuffix(date: Date): string {
    const month = this.getTwoDigits(date.getUTCMonth() + 1);
    const day = this.getTwoDigits(date.getUTCDate());
    const hours = this.getTwoDigits(date.getUTCHours());
    const minutes = this.getTwoDigits(date.getUTCMinutes());
    const seconds = this.getTwoDigits(date.getUTCSeconds());
    return `${month}-${day}-${date.getUTCFullYear()}_${hours}:${minutes}:${seconds}`;
  }

  private getTwoDigits(value: number): string {
    return String(value).padStart(2, '0');
  }
}
