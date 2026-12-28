import { expect, test } from '@playwright/test';
import { createJournal } from '../journal';

test.describe('createJournal', () => {
  const holding = () => {
    const journal = createJournal();
    const held: string[] = [];

    return {
      add: (name: string) => {
        held.push(name);
        journal.added(() => {
          held.splice(held.indexOf(name), 1);
        });
      },
      held,
      together: journal.together,
    };
  };

  test('takes back what a refused run added, the last first, and nothing added before it', () => {
    const journal = createJournal();
    const withdrawn: string[] = [];
    const add = (name: string) => {
      journal.added(() => {
        withdrawn.push(name);
      });
    };

    add('before');

    expect(() => {
      journal.together(() => {
        add('first');
        add('second');

        throw new Error('refused');
      });
    }).toThrow('refused');
    expect(withdrawn).toEqual(['second', 'first']);
  });

  test('a run taken within another stands when the other is refused', () => {
    const { add, held, together } = holding();

    expect(() => {
      together(() => {
        add('outer');
        together(() => {
          add('inner');
        });
        add('outer again');

        throw new Error('refused');
      });
    }).toThrow('refused');
    expect(held).toEqual(['inner']);
  });

  test('a run refused within another is taken back alone', () => {
    const { add, held, together } = holding();

    together(() => {
      add('outer');
      expect(() => {
        together(() => {
          add('inner');

          throw new Error('refused');
        });
      }).toThrow('refused');
      add('outer again');
    });
    expect(held).toEqual(['outer', 'outer again']);
  });
});
