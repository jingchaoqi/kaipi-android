"""Cross-compile the image decoders used by kaipi's default attachment parser."""
from pathlib import Path
import shutil
import subprocess


def install_common(sources, site, licenses, ndk):
    for folder in (sources["pillow"] / "src/PIL", sources["pillow-heif"] / "pillow_heif"):
        package = site / folder.name
        package.mkdir()
        for script in folder.glob("*.py"):
            shutil.copy2(script, package)

    licenses.mkdir(parents=True, exist_ok=True)
    for name, files in {
        "pillow": ["LICENSE"], "pillow-heif": ["LICENSE.txt"], "lcms": ["LICENSE"],
        "jpeg": ["LICENSE.md", "README.ijg"], "webp": ["COPYING", "PATENTS"],
        "heif": ["COPYING"], "de265": ["COPYING"],
    }.items():
        for file in files:
            shutil.copy2(sources[name] / file, licenses / f"{name}-{file}")
    shutil.copy2(ndk / "NOTICE.toolchain", licenses / "NDK-toolchain.txt")


def build(sdk, ndk, cache, abi, target, sources, version, site, libraries):
    tools = sdk / "cmake/3.22.1/bin"
    work = cache / "images" / abi
    prefix = work / "install"

    def cmake(source, **options):
        directory = work / source.name
        subprocess.run([
            tools / "cmake", "-S", source, "-B", directory, "-G", "Ninja",
            f"-DCMAKE_MAKE_PROGRAM={tools / 'ninja'}",
            f"-DCMAKE_TOOLCHAIN_FILE={ndk / 'build/cmake/android.toolchain.cmake'}",
            f"-DANDROID_ABI={abi}", "-DANDROID_PLATFORM=26", "-DANDROID_STL=c++_shared",
            "-DANDROID_SUPPORT_FLEXIBLE_PAGE_SIZES=ON", "-DCMAKE_BUILD_TYPE=Release",
            f"-DCMAKE_INSTALL_PREFIX={prefix}", "-DCMAKE_INSTALL_LIBDIR=lib",
            *(f"-D{key}={value}" for key, value in options.items()),
        ], check=True)
        subprocess.run([tools / "cmake", "--build", directory, "--parallel", "4", "--target", "install"], check=True)

    # Keep the LGPL libraries independently replaceable. Only HEVC decoding is needed.
    cmake(sources["de265"], ENABLE_SDL="OFF", ENABLE_DECODER="OFF")
    cmake(sources["heif"], ENABLE_PLUGIN_LOADING="OFF", WITH_EXAMPLES="OFF", BUILD_TESTING="OFF",
          BUILD_DOCUMENTATION="OFF", WITH_GDK_PIXBUF="OFF", WITH_LIBSHARPYUV="OFF",
          WITH_X265="OFF", WITH_X264="OFF", WITH_OpenH264_DECODER="OFF",
          WITH_AOM_ENCODER="OFF", WITH_AOM_DECODER="OFF",
          LIBDE265_INCLUDE_DIR=prefix / "include", LIBDE265_LIBRARY=prefix / "lib/libde265.so")
    cmake(sources["jpeg"], ENABLE_SHARED="OFF", WITH_TURBOJPEG="OFF", WITH_TOOLS="OFF",
          WITH_TESTS="OFF", WITH_SIMD="ON" if abi == "arm64-v8a" else "OFF")
    cmake(sources["webp"], BUILD_SHARED_LIBS="OFF", WEBP_BUILD_ANIM_UTILS="OFF",
          WEBP_BUILD_CWEBP="OFF", WEBP_BUILD_DWEBP="OFF", WEBP_BUILD_GIF2WEBP="OFF",
          WEBP_BUILD_IMG2WEBP="OFF", WEBP_BUILD_VWEBP="OFF", WEBP_BUILD_WEBPINFO="OFF",
          WEBP_BUILD_WEBPMUX="OFF", WEBP_BUILD_EXTRAS="OFF")
    cmake(Path(__file__).resolve().parent / "images", PILLOW=sources["pillow"] / "src",
          PILLOW_VERSION=version, HEIF=sources["pillow-heif"] / "pillow_heif", LCMS=sources["lcms"],
          PYTHON=cache / abi, SITE=site, EXT_SUFFIX=f".cpython-313-{target}.so")

    for name in ("libheif.so", "libde265.so"):
        shutil.copy2(prefix / "lib" / name, libraries)
    shutil.copy2(ndk / "toolchains/llvm/prebuilt/linux-x86_64/sysroot/usr/lib" / target / "libc++_shared.so", libraries)
