// ── Manifest ──────────────────────────────────────────────────────────────────

// What a project's own manifest holds of the dependencies its choices ask for (decision 0058): a
// second init compares what the choices plan with it, since an earlier beadc may have written it, its
// team moved it to another release of Bead, or its tools written its lines another way.

// types

// a line of a manifest, under the one that opens its table
interface ILine {
  readonly text: string;
  /** Its text with no XML comment. */
  readonly read: string;
  readonly opening: string;
  /** Whether the project's own dependencies stand there. */
  readonly own: boolean;
}

// how a manifest names a dependency
interface IForm {
  readonly manifest: RegExp;
  /** A dependency's line as init writes it, its name the first group. */
  readonly line: RegExp;
  /** The line that opens a table, its name the first group. */
  readonly opens: RegExp;
  /** The tables of the project's own dependencies. */
  readonly tables: RegExp;
  readonly isBead: (name: string) => boolean;
  /** Whether a manifest names a dependency of the project's own, in whatever form. */
  readonly names: (held: readonly ILine[], name: string) => boolean;
  /** Whether a line of a manifest is a dependency's whole. */
  readonly isLineOf: (line: string, name: string) => boolean;
  /** What gives a release on a line of Bead's. */
  readonly release: RegExp;
  /** Whether a comma parts two dependencies. */
  readonly parted?: boolean;
  /** The setting a manifest of an earlier beadc may lack, a line of its own. */
  readonly setting?: string;
  /** What it may lack besides, from its first line to its last. */
  readonly block?: { readonly from: string; readonly to: string };
}

/** What {@link manifestHeldOf} reads of a project's manifest. */
export interface IHeldManifest {
  /** The planned text, as the project's manifest has it. */
  readonly was: string;
  /** The text of the choices merged, but the comments the manifest lacks and the lines unread. */
  readonly after: string;
  /** The lines due of Bead's dependencies that the manifest gives in a form init does not read. */
  readonly unread: readonly string[];
}

// constants

// a version that names one release, an npm range's floor among them
const ONE_RELEASE = /(?<=["']\[?[~^=]?)\d+\.\d+\.\d+(?=\]?["'])/u;

const FEATURES = /(\bfeatures\s*=\s*\[)([^\]]*)\]/u;

const GROUPS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

// helpers

const literal = (name: string): string => {
  return name.replaceAll('.', String.raw`\.`);
};

const textOf = (held: readonly ILine[]): string => {
  return held
    .map(({ read }) => {
      return read;
    })
    .join('\n');
};

const ownOf = (held: readonly ILine[]): ILine[] => {
  return held.filter(({ own }) => {
    return own;
  });
};

const featuresOf = (line: string): string[] => {
  return [...(FEATURES.exec(line)?.[2] ?? '').matchAll(/"([^"]+)"/gu)].map(([, name = '']) => {
    return name;
  });
};

const FORMS: readonly IForm[] = [
  {
    manifest: /^package\.json$/u,
    line: /^\s*"([^"]+)": "(?:[~^\d]|file:|https?:|npm:)[^"]*"/u,
    opens: /^\s*"([^"]+)"\s*:\s*\{/u,
    tables: new RegExp(`^(?:${GROUPS.join('|')})$`, 'u'),
    parted: true,
    isBead: (name) => {
      return name === '@francisdesjardins/bead';
    },
    names: (held, name) => {
      const text = textOf(held);

      try {
        const read = JSON.parse(text.replace(/^\uFEFF/u, '')) as Record<string, object | undefined>;

        // ! an override or a keyword of that name is no dependency
        return GROUPS.some((group) => {
          return Object.hasOwn(read[group] ?? {}, name);
        });
      } catch {
        return text.includes(`"${name}"`);
      }
    },
    isLineOf: (line, name) => {
      return new RegExp(`^\\s*"${literal(name)}"\\s*:\\s*"[^"]*",?\\s*$`, 'u').test(line);
    },
    release: /(?<=:\s*")[^"]*\d+\.\d+\.\d+[^"]*/u,
  },
  {
    manifest: /^[^/]+\.csproj$/u,
    line: /<PackageReference Include="([^"]+)" Version="[^"]+"/u,
    opens: /<(ItemGroup)\b/u,
    tables: /^ItemGroup$/u,
    isBead: (name) => {
      return name.startsWith('FrancisDesjardins.Bead.');
    },
    names: (held, name) => {
      return new RegExp(`\\bInclude\\s*=\\s*["']${literal(name)}["']`, 'iu').test(textOf(held));
    },
    isLineOf: (line, name) => {
      return new RegExp(
        `^\\s*<PackageReference\\b[^>]*\\bInclude\\s*=\\s*["']${literal(name)}["'][^>]*/>\\s*$`,
        'iu'
      ).test(line);
    },
    release: /(?<=\bVersion(?:Override)?\s*=\s*["'])[^"']*\d+\.\d+\.\d+[^"']*/iu,
    setting: '<RestorePackagesWithLockFile>',
    block: { from: '<Target Name="FetchBeadRelease"', to: '</Target>' },
  },
  {
    manifest: /^Cargo\.toml$/u,
    line: /^([\w-]+) = \{.*? (?:tag|version) = "/u,
    opens: /^\s*\[+\s*([^\]]+?)\s*\]/u,
    tables: /^dependencies(?:\.|$)/u,
    isBead: (name) => {
      return name === 'bead' || name === 'bead-protobuf';
    },
    // ! `cargo add` writes a workspace's dependency by a dotted key, `tokio.workspace = true`: a
    // second key of that name is refused
    names: (held, name) => {
      return new RegExp(
        `^\\s*(?:"${name}"|'${name}'|${name})\\s*[.=]|^\\s*\\[.*dependencies\\.(?:"${name}"|'${name}'|${name})\\]`,
        'mu'
      ).test(textOf(ownOf(held)));
    },
    isLineOf: (line, name) => {
      return new RegExp(`^${name}\\s*=\\s*(?:"[^"]*"|\\{.*\\})\\s*(?:#.*)?$`, 'u').test(line);
    },
    release: /(?<=\b(?:tag|version)\s*=\s*"[v=^~]?)\d+\.\d+\.\d+[^"]*/u,
  },
];

const isComment = (line: string): boolean => {
  return /^\s*(?:#|<!--)/u.test(line);
};

// a manifest's lines, each with the one that opens its table
const heldLinesOf = (text: string, form: IForm): ILine[] => {
  let opening = '';
  let own = true;

  // ! a dependency in a comment is none, and a comment's lines stay counted
  const read = text
    .replaceAll(/<!--[\s\S]*?-->/gu, (comment) => {
      return comment.replaceAll(/[^\n]/gu, '');
    })
    .split('\n');

  return text.split('\n').map((line, index) => {
    const each = (read[index] ?? '').trimEnd();
    const table = form.opens.exec(each)?.[1];

    if (table !== undefined) {
      opening = each.trim();
      own = form.tables.test(table);
    }

    return { text: line.replace(/\r$/u, ''), read: each, opening, own };
  });
};

// Bead's line `own` brought to the release of `due`
// ! a range that ends at a release, or leaves it out, takes another: `[1.0.0,2.0.0)` is no 2.0.0
const movedTo = (own: string, due: { readonly line: string; readonly form: IForm }): string => {
  const { release } = due.form;
  const asked = release.exec(due.line)?.[0] ?? '';
  const version = literal(/\d+\.\d+\.\d+/u.exec(asked)?.[0] ?? '');

  return new RegExp(`(?<![\\d,(]\\s*)${version}(?!\\d|-|\\.\\d)`, 'u').test(
    release.exec(own)?.[0] ?? ''
  )
    ? own
    : own.replaceAll(new RegExp(release, `${release.flags}g`), () => {
        return asked;
      });
};

// `own` with the features of `due` it lacks
const featuredAs = (own: string, due: string): string => {
  const held = featuresOf(own);
  const asked = featuresOf(due);

  if (
    asked.every((name) => {
      return held.includes(name);
    })
  ) {
    return own;
  }

  const names = [...new Set([...held, ...asked])]
    .sort()
    .map((name) => {
      return `"${name}"`;
    })
    .join(', ');

  return FEATURES.test(own)
    ? own.replace(FEATURES, `$1${names}]`)
    : own.replace(/\s*\}/u, `, features = [${names}] }`);
};

// ! Bead's package asks for the release init writes, at least: a project's older one is refused, by
// NuGet's NU1605 say
const atLeast = (own: string, due: string): string => {
  const held = ONE_RELEASE.exec(own)?.[0];
  const asked = ONE_RELEASE.exec(due)?.[0];

  return held !== undefined &&
    asked !== undefined &&
    held.localeCompare(asked, 'en', { numeric: true }) < 0
    ? own.replace(ONE_RELEASE, asked)
    : own;
};

// what a line of the plan gives each text
interface IPair {
  readonly was?: string;
  readonly is: string;
  /** Whether it is a dependency's. */
  readonly named: boolean;
}

// * a line added after one of the file's takes its comma, or its lack of one: it takes its place before
// what follows, which the plan may not know
const partedOf = (pairs: readonly IPair[]): IPair[] => {
  let own: string | undefined;

  return pairs.map((pair, index) => {
    const next = pairs[index + 1];

    own = pair.named ? (pair.was ?? own) : undefined;

    if (own === undefined) {
      return pair;
    }

    const parts = (next?.named === true && next.was === undefined) || /,\s*$/u.test(own);

    return { ...pair, is: `${pair.is.replace(/,?\s*$/u, '')}${parts ? ',' : ''}` };
  });
};

// definition

/**
 * `planned`, the text the held choices give the file at `path`, as `held`, the project's own, has it:
 * each dependency and each setting `held` lacks left out, and each of Bead's by the line `held` gives
 * it. `after`, the text of the choices merged, gives each of those lines brought to the release asked. A
 * dependency that stays, or that the project took before a choice asked for it, is given in both texts by
 * the file's own line, brought to the release init writes where it is older. The same texts where the file
 * is no manifest.
 */
export const manifestHeldOf = (
  planned: string,
  file: {
    readonly path: string;
    readonly held: string;
    readonly after: string;
  }
): IHeldManifest => {
  const form = FORMS.find(({ manifest }) => {
    return manifest.test(file.path);
  });

  if (form === undefined) {
    return { was: planned, after: file.after, unread: [] };
  }

  const held = heldLinesOf(file.held, form);
  const lacks = (line: string): boolean => {
    return !file.held.includes(line.trim());
  };
  const unread: string[] = [];
  const plan = heldLinesOf(file.after, form);
  const { block } = form;
  // * the block's own lines, where the file lacks it
  const from =
    block === undefined || file.held.includes(block.from)
      ? -1
      : plan.findIndex(({ text }) => {
          return text.includes(block.from);
        });
  const to = plan.findIndex(({ text }, index) => {
    return index >= from && block !== undefined && text.includes(block.to);
  });
  const pairs = plan.flatMap(({ text: line, opening }, index): IPair[] => {
    if (from !== -1 && index >= from && index <= to) {
      return [{ is: line, named: false }];
    }

    const name = form.line.exec(line)?.[1];

    if (name === undefined) {
      const { setting } = form;

      // ! a line is placed by those around it, so a comment the file lacks is given nowhere
      return isComment(line) && lacks(line)
        ? []
        : setting !== undefined && line.includes(setting) && !file.held.includes(setting)
          ? [{ is: line, named: false }]
          : [{ was: line, is: line, named: false }];
    }

    const isBead = form.isBead(name);
    const lines = held.filter(({ read }) => {
      return form.isLineOf(read, name) && (!isBead || form.release.test(read));
    });
    const [own] = ownOf(lines);

    if (isBead) {
      // ! Bead's other lines, the test kit's under [dev-dependencies] say: Cargo refuses two releases of
      // one name, and NuGet takes them side by side
      const others = lines.flatMap((each) => {
        const moved = movedTo(each.text, { line, form });
        // * a project that inherits Bead's line takes its features there
        const is = own === undefined ? featuredAs(moved, line) : moved;

        return each === own || is === each.text ? [] : [each.opening, is];
      });

      unread.push(...others);

      // ! its version in another file, a table or an element of its own: said, never guessed
      if (own === undefined && form.names(held, name)) {
        unread.push(...(others.length === 0 ? [line] : []));

        return [];
      }
    }

    if (!form.names(held, name)) {
      return [{ is: line, named: true }];
    }

    if (own === undefined) {
      return [{ was: line, is: line, named: true }];
    }

    return [
      {
        was: own.text,
        is: isBead
          ? featuredAs(movedTo(own.text, { line, form }), line)
          : // * a tool the project checks itself with is no package Bead's asks for
            opening.startsWith('"devDependencies"')
            ? own.text
            : atLeast(own.text, line),
        named: true,
      },
    ];
  });

  return {
    was: pairs
      .flatMap(({ was }) => {
        return was === undefined ? [] : [was];
      })
      .join('\n'),
    after: (form.parted === true ? partedOf(pairs) : pairs)
      .map(({ is }) => {
        return is;
      })
      .join('\n'),
    unread: unread.map((line) => {
      return line.trim();
    }),
  };
};
