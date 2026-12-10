#[cfg(not(windows))]
compile_error!("kory-tile-launcher is Windows-only");

#[cfg(windows)]
fn main() {
    use kory_tile_launcher::{job, parse_args, REFUSED_EXIT_CODE};

    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let outcome = parse_args(&args).and_then(|launch| job::run(&launch));
    match outcome {
        Ok(code) => std::process::exit(code as i32),
        Err(refusal) => {
            eprintln!("kory-launch: {refusal}");
            std::process::exit(REFUSED_EXIT_CODE);
        }
    }
}
