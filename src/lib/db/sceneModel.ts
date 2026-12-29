import { saveScene, setBlocksParams } from "./director";
import { restampScene, withScenePick, type Restamp, type TimedBlock } from "../sceneModel";
import type { Scene } from "./types";

/** Give a scene its own video model, or (null) the episode's again. The scene
 *  is written first: it is what the next launch plans from. */
export async function pickSceneModel(
  scene: Scene, id: string | null,
  o: { blocks: TimedBlock[]; rows: Parameters<typeof restampScene>[3]; episodeModel: string | null | undefined },
): Promise<Restamp> {
  await saveScene(scene.id, { meta: withScenePick(scene, id) });
  const r = restampScene(scene, o.blocks, id ?? o.episodeModel, o.rows, !!id);
  await setBlocksParams(r.patches);
  return r;
}
