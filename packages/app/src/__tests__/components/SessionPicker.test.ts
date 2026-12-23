import * as fs from 'fs';
import * as path from 'path';

describe('SessionPicker touch targets', () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, '../../components/SessionPicker.tsx'),
    'utf-8',
  );

  it('addButton TouchableOpacity has hitSlop for 44pt touch target', () => {
    expect(source).toMatch(/style=\{styles\.addButton\}[\s\S]*?hitSlop/);
  });

  // #9908 — the follow button moved to SessionTabActions; its 44pt target is
  // asserted on the rendered element in components/__tests__/SessionTabRow.test.tsx.
});
