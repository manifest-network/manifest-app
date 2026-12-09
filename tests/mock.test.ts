import { afterEach, describe, expect, test } from 'bun:test';

import { clearAllMocks, mockModule } from '@/tests/mock';

describe('Mock', () => {
  afterEach(() => {
    clearAllMocks();
  });

  test('throws error when mocking a module twice', () => {
    mockModule('@/tests/data', () => ({}));
    expect(() => mockModule('@/tests/data', () => ({}))).toThrow(
      'Module "@/tests/data" is already mocked. Use force=true to overwrite.'
    );
  }, 15000);
});
