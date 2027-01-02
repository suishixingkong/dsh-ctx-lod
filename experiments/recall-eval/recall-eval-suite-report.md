# 批量归档召回评测（minimax-m3.1-flash × 2 次/场景）

| 场景 | 答对 | 召回命中 | ctx_recall 次数 | LLM 轮次 | 事实已归档 |
| --- | --- | --- | --- | --- | --- |
| multi-card-which-turn | 2/2 | 2/2 | 1,1 | 1,1 | ✓ |
| batched-card-fact | 2/2 | 0/2 | 1,1 | 1,1 | ✓ |
| batched-multi-hop | 2/2 | 2/2 | 2,2 | 1,1 | ✓ |
| batched-among-singles | 2/2 | 2/2 | 3,3 | 1,1 | ✓ |
| sliced-card-middle | 2/2 | 1/2 | 2,2 | 1,1 | ✓ |
| long-noise-persistence | 2/2 | 2/2 | 1,1 | 1,1 | ✓ |
