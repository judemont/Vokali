// In release, no Windows console opening behind the window.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    vokali_lib::run();
}
