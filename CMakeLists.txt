cmake_minimum_required(VERSION 3.16)

# The release version lives in main/version.h (SV_KNOB_FW_VERSION). Copy it into
# PROJECT_VER so the app descriptor stored in flash carries the same string — the
# USB updater reads it from there to tell which firmware a knob is running.
file(STRINGS "${CMAKE_CURRENT_LIST_DIR}/main/version.h" _sv_knob_ver_line
     REGEX "#define[ \t]+SV_KNOB_FW_VERSION")
string(REGEX MATCH "\"([^\"]+)\"" _sv_knob_ver_match "${_sv_knob_ver_line}")
if(NOT CMAKE_MATCH_1)
    message(FATAL_ERROR "SV_KNOB_FW_VERSION not found in main/version.h")
endif()
set(PROJECT_VER "${CMAKE_MATCH_1}")

include($ENV{IDF_PATH}/tools/cmake/project.cmake)
project(strong-vibes-knob-control)
