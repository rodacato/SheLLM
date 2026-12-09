const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { check, DEFAULT_DOCS } = require('../../scripts/check-doc-paths');

describe('documentation paths', () => {
  it('names no module the architecture guide cannot point at', () => {
    const { pathCount, fileCount, missingPaths, missingFiles } = check(['docs/guides/architecture.md']);

    assert.ok(pathCount + fileCount > 20, `extracted only ${pathCount + fileCount} references, so nothing was proven`);
    assert.deepStrictEqual(missingPaths, [], `paths that do not exist: ${missingPaths.join(', ')}`);
    assert.deepStrictEqual(missingFiles, [], `filenames absent from src/: ${missingFiles.join(', ')}`);
  });

  it('holds for the repository guides and references', () => {
    const docs = DEFAULT_DOCS.filter((doc) => doc !== 'docs/guides/architecture.md');
    const { pathCount, missingPaths } = check(docs);

    assert.ok(pathCount > 20, `extracted only ${pathCount} path references, so nothing was proven`);
    assert.deepStrictEqual(missingPaths, [], `paths that do not exist: ${missingPaths.join(', ')}`);
  });
});
