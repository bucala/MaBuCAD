import { Matrix4, Quaternion, Vector3 } from "three";

import type { ComponentTransform } from "@/types/document";

export function transformToMatrix({ position, quaternion }: ComponentTransform): Matrix4 {
  return new Matrix4().compose(new Vector3(...position), new Quaternion(...quaternion), new Vector3(1, 1, 1));
}

export function matrixToTransform(matrix: Matrix4): ComponentTransform {
  const position = new Vector3();
  const quaternion = new Quaternion();
  matrix.decompose(position, quaternion, new Vector3());
  quaternion.normalize();
  return {
    position: [position.x, position.y, position.z],
    quaternion: [quaternion.x, quaternion.y, quaternion.z, quaternion.w],
  };
}
