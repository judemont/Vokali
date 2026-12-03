// En release, pas de console Windows qui s'ouvre derrière la fenêtre.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    vokali_lib::run();
}
