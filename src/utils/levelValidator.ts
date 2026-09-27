import { LevelData, ValidationIssue, SpawnBox } from '../types/level';
import { getBoxType } from '../constants/boxTypes';
import { getBlockedByMap } from './autoBlocker';

export function validateLevel(data: LevelData): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const boardMap = new Map(data.BoardNodes.map(n => [n.Id, n]));
  const boxMap = new Map(data.BoxNodes.map(b => [b.Id, b]));
  const spawnerMap = new Map((data.SpawnerNodes || []).map(s => [s.Id, s]));

  // 1. Check for missing box/board pairs
  for (const bn of data.BoardNodes) {
    if (!boxMap.has(bn.Id) && !spawnerMap.has(bn.Id)) {
      issues.push({
        type: 'error',
        nodeId: bn.Id,
        message: `BoardNode "${bn.Id}" has no matching BoxNode or SpawnerNode.`,
      });
    }
  }

  for (const bx of data.BoxNodes) {
    if (!boardMap.has(bx.Id)) {
      issues.push({
        type: 'error',
        nodeId: bx.Id,
        message: `BoxNode "${bx.Id}" has no matching BoardNode.`,
      });
    }
  }

  for (const sn of (data.SpawnerNodes || [])) {
    if (!boardMap.has(sn.Id)) {
      issues.push({
        type: 'error',
        nodeId: sn.Id,
        message: `SpawnerNode "${sn.Id}" has no matching BoardNode.`,
      });
    }
  }

  // 2. Check BlockedNodes validity
  for (const bx of data.BoxNodes) {
    const myBoard = boardMap.get(bx.Id);

    for (const blockedId of bx.BlockedNodes) {
      if (blockedId === bx.Id) {
        issues.push({
          type: 'error',
          nodeId: bx.Id,
          message: `Node "${bx.Id}" cannot block itself.`,
        });
      }

      if (!boxMap.has(blockedId) && !spawnerMap.has(blockedId)) {
        issues.push({
          type: 'error',
          nodeId: bx.Id,
          message: `Node "${bx.Id}" references non-existent blocked target "${blockedId}".`,
        });
      } else if (myBoard) {
        const targetBoard = boardMap.get(blockedId);
        if (targetBoard) {
          const myLayer = myBoard.LayerId ?? myBoard.TileMapId ?? 0;
          const targetLayer = targetBoard.LayerId ?? targetBoard.TileMapId ?? 0;
          if (targetLayer >= myLayer) {
            issues.push({
              type: 'error',
              nodeId: bx.Id,
              message: `Node "${bx.Id}" (Layer ${myLayer}) cannot block "${blockedId}" (Layer ${targetLayer}). Lower/same layer is not allowed to block a higher layer (Layer 0 is lowest base, Layer 1/2/3 are on top).`,
            });
          }
        }
      }
    }

    // 3. Card capacity check
    const boxType = getBoxType(bx.TypeId);
    if (bx.InitCards.length > boxType.capacity) {
      issues.push({
        type: 'warning',
        nodeId: bx.Id,
        message: `Box "${bx.Id}" has ${bx.InitCards.length} cards, which exceeds Type ${bx.TypeId} max capacity (${boxType.capacity}).`,
      });
    }
  }

  // 4. Circular dependency detection (DFS cycle check)
  const visited = new Set<string>();
  const recStack = new Set<string>();

  function hasCycle(nodeId: string, path: string[]): boolean {
    visited.add(nodeId);
    recStack.add(nodeId);

    const bx = boxMap.get(nodeId);
    const sn = spawnerMap.get(nodeId);
    const blockedNodes = bx?.BlockedNodes || sn?.BlockedNodes || [];

    for (const nextId of blockedNodes) {
      if (!visited.has(nextId)) {
        if (hasCycle(nextId, [...path, nextId])) return true;
      } else if (recStack.has(nextId)) {
        issues.push({
          type: 'error',
          nodeId,
          message: `Circular blocking dependency detected: ${path.join(' -> ')} -> ${nextId}`,
        });
        return true;
      }
    }

    recStack.delete(nodeId);
    return false;
  }

  for (const bx of data.BoxNodes) {
    if (!visited.has(bx.Id)) {
      hasCycle(bx.Id, [bx.Id]);
    }
  }

  // 5. Card Deck vs Box Capacity balance check
  const cardDist = getCardDistribution(data);
  const coloredCaps = getColoredBoxCapacities(data);

  for (const [colStr, cap] of Object.entries(coloredCaps)) {
    const col = Number(colStr);
    const count = cardDist[col] || 0;
    if (count !== cap) {
      issues.push({
        type: 'warning',
        message: `Color ${col}: Total cards (${count}) does not match total box capacity (${cap}). Difference: ${count - cap > 0 ? `+${count - cap}` : count - cap}.`,
      });
    }
  }

  // 6. Check for fully pre-completed monocolor boxes (no puzzle challenge / feed cards)
  const allColoredBoxColors = new Set(data.BoxNodes.filter(b => !b.IsPaperBox && !getBoxType(b.TypeId).isTray).map(b => b.BoxColor));
  if (allColoredBoxColors.size > 1) {
    for (const bx of data.BoxNodes) {
      if (bx.IsPaperBox || getBoxType(bx.TypeId).isTray) continue;
      const boxType = getBoxType(bx.TypeId);
      if (bx.InitCards.length >= boxType.capacity && bx.InitCards.every(c => c === bx.BoxColor)) {
        issues.push({
          type: 'warning',
          nodeId: bx.Id,
          message: `Box "${bx.Id}" contains only matching cards (${bx.InitCards.length}/${boxType.capacity}) and is already filled up. It should contain other card colors or be incomplete.`,
        });
      }
    }
  }

  // 7. Check for excessive color variety per box (> 4 distinct colors or too many 4-color boxes)
  let fourColorBoxCount = 0;
  for (const bx of data.BoxNodes) {
    const distinctColors = new Set(bx.InitCards);
    if (distinctColors.size > 4) {
      issues.push({
        type: 'warning',
        nodeId: bx.Id,
        message: `Box "${bx.Id}" contains ${distinctColors.size} different card colors. Maximum allowed is 4 colors per box.`,
      });
    } else if (distinctColors.size === 4) {
      fourColorBoxCount++;
    }
  }
  if (fourColorBoxCount > 4) {
    issues.push({
      type: 'warning',
      message: `Level has ${fourColorBoxCount} boxes with 4 colors. Limit 4-color boxes to at most 3-4 boxes per level.`,
    });
  }

  return issues;
}

export function getCardDistribution(data: LevelData): Record<number, number> {
  const distribution: Record<number, number> = {};
  for (const bx of data.BoxNodes) {
    for (const cardColor of bx.InitCards) {
      distribution[cardColor] = (distribution[cardColor] || 0) + 1;
    }
  }
  for (const sn of (data.SpawnerNodes || [])) {
    for (const sb of sn.SpawnBoxes) {
      for (const cardColor of sb.InitCards) {
        distribution[cardColor] = (distribution[cardColor] || 0) + 1;
      }
    }
  }
  for (const cardColor of (data.InitialCards || [])) {
    distribution[cardColor] = (distribution[cardColor] || 0) + 1;
  }
  return distribution;
}

export function getColoredBoxCapacities(data: LevelData): Record<number, number> {
  const capacities: Record<number, number> = {};
  for (const bx of data.BoxNodes) {
    if (bx.IsPaperBox) continue; // Skip neutral paper trays
    const boxType = getBoxType(bx.TypeId);
    capacities[bx.BoxColor] = (capacities[bx.BoxColor] || 0) + boxType.capacity;
  }
  for (const sn of (data.SpawnerNodes || [])) {
    for (const sb of sn.SpawnBoxes) {
      if (sb.IsPaperBox) continue;
      const boxType = getBoxType(sb.TypeId);
      capacities[sb.BoxColor] = (capacities[sb.BoxColor] || 0) + boxType.capacity;
    }
  }
  return capacities;
}

export interface SolverResult {
  solvable: boolean;
  solutionMoves?: string[];
}

/**
 * Simulates clearing the level on a conveyor with `maxSlots` capacity.
 * Trays dump cards directly onto the conveyor without occupying a box slot.
 * Colored boxes occupy a conveyor slot until filled with their respective color.
 */
export function isLevelSolvable(levelData: LevelData, maxSlots = 4): SolverResult {
  const boxList = levelData.BoxNodes;
  const totalBoxes = boxList.length;
  if (totalBoxes === 0) return { solvable: true, solutionMoves: [] };

  const boxIdToIndex = new Map(boxList.map((b, idx) => [b.Id, idx]));

  const blockedByMap = getBlockedByMap(boxList);
  const blockerIndicesMap = new Map<number, number[]>();
  for (let i = 0; i < boxList.length; i++) {
    const blockers = blockedByMap.get(boxList[i].Id) || [];
    blockerIndicesMap.set(
      i,
      blockers.map(id => boxIdToIndex.get(id)!).filter(idx => idx !== undefined)
    );
  }

  const memo = new Set<string>();
  const maxStates = 5000;

  function serializeState(clearedMask: number, docked: Array<{ color: number; count: number; cap: number }>, belt: number[]): string {
    const beltCounts: number[] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (const c of belt) beltCounts[c] = (beltCounts[c] || 0) + 1;
    const dockedStr = docked.map(d => `${d.color}:${d.count}/${d.cap}`).sort().join(';');
    return `${clearedMask}|${dockedStr}|${beltCounts.join(',')}`;
  }

  function dfs(
    clearedMask: number,
    docked: Array<{ id: string; color: number; count: number; cap: number }>,
    belt: number[],
    path: string[]
  ): string[] | null {
    if (memo.size > maxStates) return null;

    let newDocked = docked.map(d => ({ ...d }));
    let newBelt = [...belt];
    let changed = true;

    while (changed) {
      changed = false;
      for (let i = 0; i < newBelt.length; i++) {
        const c = newBelt[i];
        const target = newDocked.find(d => d.color === c && d.count < d.cap);
        if (target) {
          target.count++;
          newBelt.splice(i, 1);
          changed = true;
          break;
        }
      }
      const beforeLen = newDocked.length;
      newDocked = newDocked.filter(d => d.count < d.cap);
      if (newDocked.length < beforeLen) {
        changed = true;
      }
    }

    if (clearedMask === (1 << totalBoxes) - 1 && newDocked.length === 0 && newBelt.length === 0) {
      return path;
    }

    const stateKey = serializeState(clearedMask, newDocked, newBelt);
    if (memo.has(stateKey)) return null;
    memo.add(stateKey);

    const availableBoxIndices: number[] = [];
    for (let i = 0; i < totalBoxes; i++) {
      if ((clearedMask & (1 << i)) !== 0) continue;
      const blockers = blockerIndicesMap.get(i) || [];
      const isUnblocked = blockers.every(bIdx => (clearedMask & (1 << bIdx)) !== 0);
      if (isUnblocked) {
        availableBoxIndices.push(i);
      }
    }

    if (availableBoxIndices.length === 0) {
      return null;
    }

    // Branch 1: Trays dump cards without occupying conveyor slots
    for (const idx of availableBoxIndices) {
      const box = boxList[idx];
      const isTray = Boolean(box.IsPaperBox || getBoxType(box.TypeId).isTray);
      if (isTray) {
        const nextMask = clearedMask | (1 << idx);
        const nextBelt = [...newBelt, ...box.InitCards];
        const res = dfs(nextMask, newDocked, nextBelt, [...path, `Tray:${box.Id}`]);
        if (res) return res;
      }
    }

    // Branch 2: Colored boxes dock into an available conveyor slot
    if (newDocked.length < maxSlots) {
      const candidates = availableBoxIndices.filter(idx => !boxList[idx].IsPaperBox && !getBoxType(boxList[idx].TypeId).isTray);

      for (const idx of candidates) {
        const box = boxList[idx];
        const bType = getBoxType(box.TypeId);
        let inBoxCount = 0;
        const toBelt: number[] = [];
        for (const c of box.InitCards) {
          if (c === box.BoxColor && inBoxCount < bType.capacity) {
            inBoxCount++;
          } else {
            toBelt.push(c);
          }
        }

        const nextMask = clearedMask | (1 << idx);
        const nextDocked = [...newDocked, { id: box.Id, color: box.BoxColor, count: inBoxCount, cap: bType.capacity }];
        const nextBelt = [...newBelt, ...toBelt];

        const res = dfs(nextMask, nextDocked, nextBelt, [...path, `Box:${box.Id}`]);
        if (res) return res;
      }
    }

    return null;
  }

  const initialBelt = levelData.InitialCards ? [...levelData.InitialCards] : [];
  const solution = dfs(0, [], initialBelt, []);
  return {
    solvable: solution !== null,
    solutionMoves: solution || undefined,
  };
}

export interface BalanceResult {
  level: LevelData;
  solvable: boolean;
  attempts: number;
}

export function getMaxColorsForCapacity(capacity: number): number {
  if (capacity <= 4) return 2;
  if (capacity <= 6) return 3;
  if (capacity <= 8) return 4;
  return 4; // 10 slot box (and above) maximum 4 colors
}

interface BoxHolder {
  id: string;
  isSpawner: boolean;
  spawnerId?: string;
  spawnerBoxIdx?: number;
  boxColor: number;
  capacity: number;
  layerId: number;
  isTray: boolean;
  maxColors: number;
}

export function getEqualChunks(cap: number, numColors: number): number[] {
  const base = Math.floor(cap / numColors);
  const rem = cap % numColors;
  const chunks: number[] = [];
  for (let i = 0; i < numColors; i++) {
    chunks.push(base + (i < rem ? 1 : 0));
  }
  return chunks;
}

/**
 * Balances the deck so that:
 * 1. Shuffles starting from the completed form (all boxes containing their matching item color).
 * 2. Swaps items only between boxes on the same layer or adjacent layer (|layerA - layerB| <= 1).
 * 3. Enforces capacity-based max color limits:
 *    - 4 slot box: max 2 colors
 *    - 6 slot box: max 3 colors
 *    - 8 slot box: max 4 colors
 *    - 10 slot box: max 4 colors
 * 4. Total card counts exactly match total colored box capacities (0 validation warnings).
 * 5. The resulting level is verified solvable with `maxSlots` conveyor slots (default: 4).
 */
export function balanceLevelCardDeckResult(data: LevelData, maxSlots = 4): BalanceResult {
  const coloredCaps = getColoredBoxCapacities(data);
  const colors = Object.keys(coloredCaps).map(Number).filter(c => coloredCaps[c] > 0);
  if (colors.length === 0) {
    return { level: data, solvable: true, attempts: 0 };
  }

  const boardMap = new Map(data.BoardNodes.map(n => [n.Id, n]));

  // Build list of all box holders
  const holders: BoxHolder[] = [];

  for (const bx of data.BoxNodes) {
    const isTray = Boolean(bx.IsPaperBox || getBoxType(bx.TypeId).isTray);
    const bType = getBoxType(bx.TypeId, isTray);
    const bn = boardMap.get(bx.Id);
    const layerId = bn ? (bn.LayerId ?? bn.TileMapId ?? 0) : 0;
    holders.push({
      id: bx.Id,
      isSpawner: false,
      boxColor: bx.BoxColor,
      capacity: bType.capacity,
      layerId,
      isTray,
      maxColors: getMaxColorsForCapacity(bType.capacity),
    });
  }

  for (const sn of (data.SpawnerNodes || [])) {
    const bn = boardMap.get(sn.Id);
    const baseLayerId = bn ? (bn.LayerId ?? bn.TileMapId ?? 0) : 0;
    for (let sIdx = 0; sIdx < sn.SpawnBoxes.length; sIdx++) {
      const sb = sn.SpawnBoxes[sIdx];
      const isTray = Boolean(sb.IsPaperBox || getBoxType(sb.TypeId).isTray);
      const bType = getBoxType(sb.TypeId, isTray);
      holders.push({
        id: sb.Id,
        isSpawner: true,
        spawnerId: sn.Id,
        spawnerBoxIdx: sIdx,
        boxColor: sb.BoxColor,
        capacity: bType.capacity,
        layerId: baseLayerId,
        isTray,
        maxColors: getMaxColorsForCapacity(bType.capacity),
      });
    }
  }

  if (holders.length === 0) {
    return { level: data, solvable: true, attempts: 0 };
  }

  // Account for initial belt cards if present
  const beltCardCounts: Record<number, number> = {};
  for (const c of (data.InitialCards || [])) {
    beltCardCounts[c] = (beltCardCounts[c] || 0) + 1;
  }

  const completedCardsMap = new Map<string, number[]>();

  const trays = holders.filter(h => h.isTray);
  const coloredHolders = holders.filter(h => !h.isTray);

  // Group colored holders by color
  const holdersByColor: Record<number, BoxHolder[]> = {};
  for (const ch of coloredHolders) {
    if (!holdersByColor[ch.boxColor]) holdersByColor[ch.boxColor] = [];
    holdersByColor[ch.boxColor].push(ch);
  }

  for (const c of colors) {
    const colHolders = holdersByColor[c] || [];
    const totalCap = colHolders.reduce((s, h) => s + h.capacity, 0);
    const beltCount = beltCardCounts[c] || 0;
    let cardsForBoxes = Math.max(0, totalCap - beltCount);

    for (let i = 0; i < colHolders.length; i++) {
      const h = colHolders[i];
      const count = Math.min(cardsForBoxes, h.capacity);
      completedCardsMap.set(h.id, Array(count).fill(c));
      cardsForBoxes -= count;
    }
  }

  // If trays exist, transfer some cards from colored boxes at same/adjacent layer into trays
  for (const tray of trays) {
    const trayCards: number[] = [];
    const eligibleDonors = coloredHolders.filter(
      ch => Math.abs(ch.layerId - tray.layerId) <= 1 && (completedCardsMap.get(ch.id)?.length || 0) > 2
    );

    let needed = tray.capacity;
    while (needed > 0 && eligibleDonors.length > 0) {
      for (const donor of eligibleDonors) {
        if (needed <= 0) break;
        const dCards = completedCardsMap.get(donor.id)!;
        if (dCards.length > 2) {
          const take = Math.min(needed, 2);
          for (let k = 0; k < take; k++) {
            trayCards.push(dCards.pop()!);
          }
          needed -= take;
        }
      }
      break;
    }
    completedCardsMap.set(tray.id, trayCards);
  }

  if (colors.length <= 1) {
    const candidateLevel: LevelData = {
      ...data,
      BoxNodes: data.BoxNodes.map(bx => ({
        ...bx,
        InitCards: completedCardsMap.get(bx.Id) || bx.InitCards,
      })),
      SpawnerNodes: (data.SpawnerNodes || []).map(sn => ({
        ...sn,
        SpawnBoxes: sn.SpawnBoxes.map(sb => ({
          ...sb,
          InitCards: completedCardsMap.get(sb.Id) || sb.InitCards,
        })),
      })),
    };
    return { level: candidateLevel, solvable: true, attempts: 0 };
  }

  let bestLevel = data;
  let attempts = 0;
  const maxAttempts = 500;

  while (attempts < maxAttempts) {
    attempts++;

    // Clone completed form cards
    const currentCardsMap = new Map<string, number[]>();
    for (const h of holders) {
      currentCardsMap.set(h.id, [...(completedCardsMap.get(h.id) || [])]);
    }

    // Perform layer-constrained shuffle
    const numSwaps = Math.max(120, holders.length * 25);

    for (let step = 0; step < numSwaps; step++) {
      // Pick random holder A
      const aIdx = Math.floor(Math.random() * holders.length);
      const holderA = holders[aIdx];
      const cardsA = currentCardsMap.get(holderA.id) || [];
      if (cardsA.length === 0) continue;

      // Find eligible partner holders B (same layer or adjacent layer)
      const eligiblePartners = holders.filter(
        h => h.id !== holderA.id && Math.abs(h.layerId - holderA.layerId) <= 1 && (currentCardsMap.get(h.id)?.length || 0) > 0
      );
      if (eligiblePartners.length === 0) continue;

      const holderB = eligiblePartners[Math.floor(Math.random() * eligiblePartners.length)];
      const cardsB = currentCardsMap.get(holderB.id) || [];

      // Find distinct colors in A and B
      const distinctA = Array.from(new Set(cardsA));
      const distinctB = Array.from(new Set(cardsB));

      // Filter colors where cA != cB
      const candidatePairs: Array<{ cA: number; cB: number }> = [];
      for (const cA of distinctA) {
        for (const cB of distinctB) {
          if (cA !== cB) {
            candidatePairs.push({ cA, cB });
          }
        }
      }
      if (candidatePairs.length === 0) continue;

      const { cA, cB } = candidatePairs[Math.floor(Math.random() * candidatePairs.length)];

      const countA = cardsA.filter(c => c === cA).length;
      const countB = cardsB.filter(c => c === cB).length;

      // Choose swap chunk size (1 or 2)
      const maxK = Math.min(countA, countB);
      const k = maxK >= 2 ? (Math.random() < 0.75 ? 2 : 1) : 1;

      // Simulate swap for A: remove k of cA, add k of cB
      const simCardsA = [...cardsA];
      let removedA = 0;
      for (let i = simCardsA.length - 1; i >= 0 && removedA < k; i--) {
        if (simCardsA[i] === cA) {
          simCardsA.splice(i, 1);
          removedA++;
        }
      }
      for (let i = 0; i < k; i++) simCardsA.push(cB);
      const colorsInA = new Set(simCardsA).size;
      if (colorsInA > holderA.maxColors) continue;

      // Simulate swap for B: remove k of cB, add k of cA
      const simCardsB = [...cardsB];
      let removedB = 0;
      for (let i = simCardsB.length - 1; i >= 0 && removedB < k; i--) {
        if (simCardsB[i] === cB) {
          simCardsB.splice(i, 1);
          removedB++;
        }
      }
      for (let i = 0; i < k; i++) simCardsB.push(cA);
      const colorsInB = new Set(simCardsB).size;
      if (colorsInB > holderB.maxColors) continue;

      // Apply swap
      currentCardsMap.set(holderA.id, simCardsA);
      currentCardsMap.set(holderB.id, simCardsB);
    }

    // Monocolor fix pass: Ensure colored boxes are not 100% full of only their own color
    if (colors.length > 1) {
      for (const h of coloredHolders) {
        const cards = currentCardsMap.get(h.id) || [];
        if (cards.length >= h.capacity && cards.every(c => c === h.boxColor)) {
          // Find an eligible partner with adjacent layer
          const eligiblePartners = holders.filter(
            p => p.id !== h.id && Math.abs(p.layerId - h.layerId) <= 1 && (currentCardsMap.get(p.id) || []).some(c => c !== h.boxColor)
          );
          if (eligiblePartners.length > 0) {
            const partner = eligiblePartners[Math.floor(Math.random() * eligiblePartners.length)];
            const pCards = currentCardsMap.get(partner.id) || [];
            const otherCols = Array.from(new Set(pCards.filter(c => c !== h.boxColor)));
            if (otherCols.length > 0) {
              const cB = otherCols[0];
              const k = Math.min(2, pCards.filter(c => c === cB).length, cards.filter(c => c === h.boxColor).length);
              if (k > 0) {
                const simA = [...cards];
                let remA = 0;
                for (let i = simA.length - 1; i >= 0 && remA < k; i--) {
                  if (simA[i] === h.boxColor) { simA.splice(i, 1); remA++; }
                }
                for (let i = 0; i < k; i++) simA.push(cB);

                const simB = [...pCards];
                let remB = 0;
                for (let i = simB.length - 1; i >= 0 && remB < k; i--) {
                  if (simB[i] === cB) { simB.splice(i, 1); remB++; }
                }
                for (let i = 0; i < k; i++) simB.push(h.boxColor);

                if (new Set(simA).size <= h.maxColors && new Set(simB).size <= partner.maxColors) {
                  currentCardsMap.set(h.id, simA);
                  currentCardsMap.set(partner.id, simB);
                }
              }
            }
          }
        }
      }
    }

    // Group cards contiguously in each box
    for (const h of holders) {
      const rawCards = currentCardsMap.get(h.id) || [];
      const groups = new Map<number, number>();
      for (const c of rawCards) {
        groups.set(c, (groups.get(c) || 0) + 1);
      }

      const grouped: number[] = [];
      // Put matching boxColor cards first if present
      if (!h.isTray && groups.has(h.boxColor)) {
        const count = groups.get(h.boxColor)!;
        for (let k = 0; k < count; k++) grouped.push(h.boxColor);
        groups.delete(h.boxColor);
      }
      for (const [col, count] of groups.entries()) {
        for (let k = 0; k < count; k++) grouped.push(col);
      }

      currentCardsMap.set(h.id, grouped);
    }

    // Build candidate level
    const candidateLevel: LevelData = {
      ...data,
      BoxNodes: data.BoxNodes.map(bx => ({
        ...bx,
        InitCards: currentCardsMap.get(bx.Id) || bx.InitCards,
      })),
      SpawnerNodes: (data.SpawnerNodes || []).map(sn => ({
        ...sn,
        SpawnBoxes: sn.SpawnBoxes.map(sb => ({
          ...sb,
          InitCards: currentCardsMap.get(sb.Id) || sb.InitCards,
        })),
      })),
    };

    // Verify rules
    // Rule 1: No box is empty
    const hasEmpty = candidateLevel.BoxNodes.some(b => !b.InitCards || b.InitCards.length === 0);
    if (hasEmpty) continue;

    // Rule 2: Max colors per box respected
    const violatesMaxColors = candidateLevel.BoxNodes.some(b => {
      const bType = getBoxType(b.TypeId, b.IsPaperBox);
      const maxC = getMaxColorsForCapacity(bType.capacity);
      return new Set(b.InitCards).size > maxC;
    });
    if (violatesMaxColors) continue;

    // Rule 3: No monocolor filled colored box
    if (colors.length > 1) {
      const hasMonocolorFilled = candidateLevel.BoxNodes.some(b => {
        if (b.IsPaperBox || getBoxType(b.TypeId).isTray) return false;
        const bType = getBoxType(b.TypeId);
        return b.InitCards.length >= bType.capacity && b.InitCards.every(c => c === b.BoxColor);
      });
      if (hasMonocolorFilled) continue;
    }

    // Rule 4: Total cards exactly match colored capacities
    const issues = validateLevel(candidateLevel);
    const hasCapError = issues.some(i => i.message.includes('does not match total box capacity'));
    if (hasCapError) continue;

    // Check solvability
    const solveRes = isLevelSolvable(candidateLevel, maxSlots);
    if (solveRes.solvable) {
      return {
        level: candidateLevel,
        solvable: true,
        attempts,
      };
    }

    bestLevel = candidateLevel;
  }

  return {
    level: bestLevel,
    solvable: false,
    attempts,
  };
}

export function balanceLevelCardDeck(data: LevelData, maxSlots = 4): LevelData {
  return balanceLevelCardDeckResult(data, maxSlots).level;
}
