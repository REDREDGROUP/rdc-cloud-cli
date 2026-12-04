// Test-owned replacement, never shipped in the package or selected by runtime code.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const fail = (operation) => {
  if (process.env.RDC_TEST_VAULT_FAILURE === operation) {
    throw new Error('SYNTHETIC_PRIVATE_NATIVE_ERROR');
  }
};

export class AsyncEntry {
  constructor(service, account, options) {
    fail('constructor');
    assert.equal(options.linux.store, 'secret-service');
    assert.ok(process.env.RDC_TEST_CONFIG_DIR, 'Tests must isolate the credential directory');
    this.directory = join(process.env.RDC_TEST_CONFIG_DIR, 'test-vault');
    this.path = join(
      this.directory,
      `${createHash('sha256')
        .update(service + account)
        .digest('hex')}.json`,
    );
  }
  async setPassword(value) {
    fail('write');
    await mkdir(this.directory, { recursive: true });
    await writeFile(this.path, value);
    if (process.env.RDC_TEST_VAULT_FAILURE === 'commit') {
      await writeFile(join(process.env.RDC_TEST_CONFIG_DIR, 'credentials.json'), 'OTHER_SYNTHETIC_LOGIN');
    }
  }
  async getPassword() {
    fail('read');
    if (process.env.RDC_TEST_VAULT_FAILURE === 'mismatch') {
      return 'SYNTHETIC_MISMATCH';
    }
    try {
      return await readFile(this.path, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
  }
  async deleteCredential() {
    fail('delete');
    await rm(this.path, { force: true });
    return true;
  }
}
