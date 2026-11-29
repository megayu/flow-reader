import { rgbToHex } from '@/styles/theme'

type Triplet = [number, number, number]
type Rgb = readonly [number, number, number, ...number[]]
type Matrix3 = readonly [Readonly<Triplet>, Readonly<Triplet>, Readonly<Triplet>]

// Björn Ottosson's direct linear sRGB ↔ OKLab coefficients.
// https://bottosson.github.io/posts/oklab/#converting-from-linear-srgb-to-oklab
const linearSrgbToLms: Matrix3 = [
  [0.4122214708, 0.5363325363, 0.0514459929],
  [0.2119034982, 0.6806995451, 0.1073969566],
  [0.0883024619, 0.2817188376, 0.6299787005],
]
const lmsRootToOklab: Matrix3 = [
  [0.2104542553, 0.793617785, -0.0040720468],
  [1.9779984951, -2.428592205, 0.4505937099],
  [0.0259040371, 0.7827717662, -0.808675766],
]
const oklabToLmsRoot: Matrix3 = [
  [1, 0.3963377774, 0.2158037573],
  [1, -0.1055613458, -0.0638541728],
  [1, -0.0894841775, -1.291485548],
]
const lmsToLinearSrgb: Matrix3 = [
  [4.0767416621, -3.3077115913, 0.2309699292],
  [-1.2684380046, 2.6097574011, -0.3413193965],
  [-0.0041960863, -0.7034186147, 1.707614701],
]

// Fixed OKLab lightness anchors from the dark fallback panel and hover surfaces.
const compressionStart = 0.342
const compressionLimit = 0.418
const separation = 0.025

export function compressEpubBackground(rgb: Rgb, authored: string): string {
  const [lightness, a, b] = toOklab(rgb)
  if (lightness <= compressionStart) return authored

  const fraction = (lightness - compressionStart) / (1 - compressionStart)
  return rgbToHex(toSrgb(compressionStart + fraction * (compressionLimit - compressionStart), a, b))
}

export function separateNearEpubBackground(
  candidate: Rgb,
  backdrop: Rgb,
  authored: Rgb,
  dark: boolean,
  authoredBackdrop?: Rgb,
): string | undefined {
  const lab = toOklab(candidate)
  const under = toOklab(backdrop)
  const current = colorDistance(lab, under)
  if (current >= separation) return

  const minimum = minimumSeparation(authored, authoredBackdrop)
  if (current >= minimum) return

  const [lightness, a, b] = lab
  const lightnessLimit = dark ? compressionLimit : 1
  const chromaDistanceSquared = (a - under[1]) ** 2 + (b - under[2]) ** 2
  const lightnessGap = Math.sqrt(Math.max(0, minimum ** 2 - chromaDistanceSquared))
  // Allow for rounding to 8-bit sRGB when converting the candidate back.
  const roundingAllowance = 0.002
  for (const gap of [lightnessGap, minimum]) {
    const darker = under[0] - gap - roundingAllowance
    const lighter = under[0] + gap + roundingAllowance
    const nearestFirst = lightness < under[0] ? [darker, lighter] : [lighter, darker]
    for (const target of nearestFirst) {
      if (target < 0 || target > lightnessLimit) continue
      const adjusted = toSrgb(target, a, b)
      const encoded = toOklab(adjusted)
      if (encoded[0] <= lightnessLimit && colorDistance(encoded, under) >= minimum) return rgbToHex(adjusted)
    }
  }
}

export function findUnusedEpubBackground(
  rgb: Rgb,
  dark: boolean,
  occupied: ReadonlyMap<string, string>,
  authored: Rgb,
  backdrop?: Rgb,
  authoredBackdrop?: Rgb,
) {
  const [lightness, a, b] = toOklab(rgb)
  const under = backdrop && toOklab(backdrop)
  const minimum = minimumSeparation(authored, authoredBackdrop)
  const limit = dark ? compressionLimit : 1
  // Try nearby shades first, using the theme's lightness range as the search bound.
  const steps = Math.ceil(limit / separation)
  for (let step = 1; step <= steps; step++) {
    const offset = separation * step
    for (const target of [lightness - offset, lightness + offset]) {
      if (target < 0 || target > limit) continue
      const color = toSrgb(target, a, b)
      const hex = rgbToHex(color)
      if (occupied.has(hex)) continue
      const lab = toOklab(color)
      if (lab[0] <= limit && (!under || colorDistance(lab, under) >= minimum)) return hex
    }
  }
}

function minimumSeparation(authored: Rgb, authoredBackdrop?: Rgb) {
  return authoredBackdrop
    ? Math.min(separation, colorDistance(toOklab(authored), toOklab(authoredBackdrop)))
    : separation
}

function colorDistance(first: Triplet, second: Triplet) {
  return Math.hypot(first[0] - second[0], first[1] - second[1], first[2] - second[2])
}

function toOklab([red, green, blue]: Rgb): Triplet {
  const linearRgb = [red, green, blue].map((channel) => {
    const value = channel / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }) as Triplet
  const [l, m, s] = multiplyMatrix(linearSrgbToLms, linearRgb)
  return multiplyMatrix(lmsRootToOklab, [Math.cbrt(l), Math.cbrt(m), Math.cbrt(s)])
}

function toLinearRgb(lightness: number, a: number, b: number): Triplet {
  const [l, m, s] = multiplyMatrix(oklabToLmsRoot, [lightness, a, b])
  return multiplyMatrix(lmsToLinearSrgb, [l ** 3, m ** 3, s ** 3])
}

function multiplyMatrix([first, second, third]: Matrix3, [x, y, z]: Triplet): Triplet {
  return [
    first[0] * x + first[1] * y + first[2] * z,
    second[0] * x + second[1] * y + second[2] * z,
    third[0] * x + third[1] * y + third[2] * z,
  ]
}

function toSrgb(lightness: number, a: number, b: number): Triplet {
  const inGamut = (rgb: Triplet) => rgb.every((channel) => channel >= 0 && channel <= 1)
  let rgb = toLinearRgb(lightness, a, b)
  if (!inGamut(rgb)) {
    // Lower chroma along the same hue, preserving the requested lightness.
    let low = 0
    let high = 1
    rgb = toLinearRgb(lightness, 0, 0)
    for (let step = 0; step < 20; step++) {
      const scale = (low + high) / 2
      const candidate = toLinearRgb(lightness, a * scale, b * scale)
      if (inGamut(candidate)) {
        low = scale
        rgb = candidate
      } else {
        high = scale
      }
    }
  }
  return rgb.map((value) =>
    Math.round(255 * (value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055)),
  ) as Triplet
}
