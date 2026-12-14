import { DIRS, emptyBoard, simulate, type Board } from "@/lib/game";
import {
  BASE_WEIGHTS,
  POSTURES,
  POSTURE_WEIGHTS,
  boardOf,
  createSearch,
  emptyCells,
  evaluateRows,
  moveRows,
  mulberry32,
  rolloutScore,
  rowsOf,
  spawnAt,
  type Weights,
} from "@/lib/search";

function randomBoard(random: () => number): Board {
  const board = emptyBoard();
  for (let n = 0; n < 7; n += 1) {
    const cells: number[][] = [];
    for (let r = 0; r < 4; r += 1) {
      for (let c = 0; c < 4; c += 1) {
        if (!board[r][c]) cells.push([r, c]);
      }
    }
    const cell = cells[Math.floor(random() * cells.length)];
    board[cell[0]][cell[1]] = 2 ** (1 + Math.floor(random() * 6));
  }
  return board;
}

/**
 * Recomputes the tuned heuristic line by line, exactly as the reference does:
 * the row table (constant + empty + merges - mono - sum) is summed over the
 * four rows AND over the four columns, so every term is counted twice.
 */
function naiveEvaluate(board: Board, weights: Weights): number {
  const exp = board.map((row) =>
    row.map((value) => (value === 0 ? 0 : Math.round(Math.log2(value)))),
  );
  const lines: number[][] = [];
  for (let r = 0; r < 4; r += 1) lines.push(exp[r].slice());
  for (let c = 0; c < 4; c += 1) {
    lines.push([exp[0][c], exp[1][c], exp[2][c], exp[3][c]]);
  }

  let total = 0;
  for (const line of lines) {
    let sum = 0;
    let empty = 0;
    let merges = 0;
    let prev = 0;
    let counter = 0;
    for (const rank of line) {
      sum += rank ** 3.5;
      if (rank === 0) {
        empty += 1;
      } else {
        if (prev === rank) counter += 1;
        else if (counter > 0) {
          merges += 1 + counter;
          counter = 0;
        }
        prev = rank;
      }
    }
    if (counter > 0) merges += 1 + counter;

    let monoLeft = 0;
    let monoRight = 0;
    for (let i = 1; i < 4; i += 1) {
      if (line[i - 1] > line[i]) monoLeft += line[i - 1] ** 4 - line[i] ** 4;
      else monoRight += line[i] ** 4 - line[i - 1] ** 4;
    }

    total +=
      200000 +
      weights.empty * empty +
      weights.merges * merges -
      weights.mono * Math.min(monoLeft, monoRight) -
      weights.sum * sum;
  }
  return total;
}

function mirrorHorizontal(board: Board): Board {
  return board.map((row) => row.slice().reverse());
}

function mirrorVertical(board: Board): Board {
  return board
    .slice()
    .reverse()
    .map((row) => row.slice());
}

describe("search rules", () => {
  test("every direction matches lib/game.simulate", () => {
    const random = mulberry32(424242);
    for (let i = 0; i < 1200; i += 1) {
      const board = randomBoard(random);
      const rows = rowsOf(board);
      for (const dir of DIRS) {
        const fast = moveRows(rows, dir);
        const slow = simulate(board, dir);
        expect(boardOf(fast.rows)).toEqual(slow.board);
        expect(fast.gained).toBe(slow.gained);
        expect(fast.moved).toBe(slow.moved);
      }
    }
  });

  test("evaluateRows matches the reference heuristic line by line", () => {
    const random = mulberry32(7);
    for (let i = 0; i < 400; i += 1) {
      const board = randomBoard(random);
      const rows = rowsOf(board);
      for (const posture of POSTURES) {
        const weights = POSTURE_WEIGHTS[posture];
        expect(evaluateRows(rows, weights)).toBeCloseTo(
          naiveEvaluate(board, weights),
          6,
        );
      }
    }
  });
});

describe("expectimax", () => {
  const options = { depth: 3, budget: 120000, cprob: 1e-4 };

  test("is deterministic and only returns legal moves", () => {
    const random = mulberry32(11);
    const board = randomBoard(random);
    const search = createSearch(options);
    const first = search.rank(board);
    const second = search.rank(board);
    expect(second.map((entry) => entry.dir)).toEqual(
      first.map((entry) => entry.dir),
    );
    for (const entry of first) {
      expect(simulate(board, entry.dir).moved).toBe(true);
    }
    expect(first.length).toBeGreaterThan(1);
  });

  test("honours exclusions", () => {
    const board: Board = [
      [2, 4, 2, 4],
      [4, 2, 4, 2],
      [2, 4, 2, 4],
      [4, 2, 4, 0],
    ];
    const search = createSearch(options);
    const ranked = search.rank(board, ["left"]);
    expect(ranked.map((entry) => entry.dir)).not.toContain("left");
  });

  /**
   * The search must be invariant under mirroring the board: horizontal mirror
   * swaps left/right, vertical mirror swaps up/down. If a spawned 4-tile were
   * placed on the wrong row or column this symmetry would break.
   */
  test("is symmetric under horizontal and vertical mirroring", () => {
    // No node budget here on purpose: a budget truncates whichever subtrees the
    // traversal reaches first, which legitimately differs between mirrorings.
    const unbounded = { depth: 3, cprob: 1e-4 };
    const random = mulberry32(2024);
    for (let i = 0; i < 3; i += 1) {
      const board = randomBoard(random);
      const search = createSearch(unbounded);
      const base = search
        .rank(board)
        .map((entry) => entry.value)
        .sort((a, b) => a - b);

      const horizontal = search
        .rank(mirrorHorizontal(board))
        .map((entry) => entry.value)
        .sort((a, b) => a - b);
      const vertical = search
        .rank(mirrorVertical(board))
        .map((entry) => entry.value)
        .sort((a, b) => a - b);

      for (let k = 0; k < base.length; k += 1) {
        expect(horizontal[k]).toBeCloseTo(base[k], 4);
        expect(vertical[k]).toBeCloseTo(base[k], 4);
      }
    }
  });

  test("a larger budget never lowers the chosen value", () => {
    const board: Board = [
      [1024, 512, 256, 128],
      [64, 32, 16, 8],
      [4, 2, 0, 0],
      [0, 0, 0, 0],
    ];
    const cheap = createSearch({ depth: 4, budget: 20000 }).rank(board)[0]
      .value;
    const rich = createSearch({ depth: 4, budget: 200000 }).rank(board)[0]
      .value;
    // Both are valid searches; the deeper budget must not see a worse maximum.
    expect(rich).toBeGreaterThanOrEqual(cheap - 1e-3);
  });
});

describe("rolloutScore", () => {
  const board: Board = [
    [8, 4, 2, 0],
    [4, 2, 0, 0],
    [2, 0, 0, 0],
    [0, 0, 0, 0],
  ];

  test("is deterministic per seed", () => {
    const a = rolloutScore(board, BASE_WEIGHTS, 40, 1234);
    const b = rolloutScore(board, BASE_WEIGHTS, 40, 1234);
    expect(a).toBe(b);
  });

  test("earns points on an open board", () => {
    expect(rolloutScore(board, BASE_WEIGHTS, 40, 99)).toBeGreaterThan(0);
  });
});
