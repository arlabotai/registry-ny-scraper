export class ScraperError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details: { bank?: string } = {}
  ) {
    super(message);
    this.name = 'ScraperError';
  }
}
