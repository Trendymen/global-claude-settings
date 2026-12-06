export class ConfigMergeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigMergeError';
    this.exitCode = 3;
  }
}

export class LegacyMigrationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LegacyMigrationError';
    this.exitCode = 3;
  }
}
